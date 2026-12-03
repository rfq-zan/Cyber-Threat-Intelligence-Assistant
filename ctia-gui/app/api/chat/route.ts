import { NextResponse } from 'next/server';
import http from 'http';

const rateLimitMap = new Map<string, { count: number; startTime: number }>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 3;
const BACKEND_TIMEOUT_MS = 15 * 60 * 1000; 

function forwardQueryToBackend(
  payload: Record<string, unknown>,
  backendUrl: string,
  timeoutMs: number = BACKEND_TIMEOUT_MS
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(backendUrl);
    const serializedPayload = JSON.stringify(payload);

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 80,
        path: parsedUrl.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(serializedPayload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let rawData = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          rawData += chunk;
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode || 500, body: rawData });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Backend request timed out after ${timeoutMs} ms`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.write(serializedPayload);
    req.end();
  });
}

export async function POST(request: Request) {
  try {
    const ip =
      request.headers.get('x-forwarded-for') ||
      request.headers.get('x-real-ip') ||
      'unknown_ip';

    const currentTime = Date.now();
    const rateData = rateLimitMap.get(ip);

    if (rateData) {
      if (currentTime - rateData.startTime > RATE_LIMIT_WINDOW_MS) {
        rateLimitMap.set(ip, { count: 1, startTime: currentTime });
      } else {
        rateData.count++;

        if (rateData.count > MAX_REQUESTS) {
          console.warn(`[SECURITY] DoS mitigated. Rate limit exceeded for IP: ${ip}`);

          return NextResponse.json(
            {
              answer: `> [SECURITY BREACH DETECTED]: Traffic anomaly detected. Rate limit exceeded (Max ${MAX_REQUESTS} req/min). Connection temporarily suspended to protect inference hardware.`,
              status: 'blocked',
              topic_summary:
                'RATE_LIMIT_EXCEEDED - Potential attack mitigated. Connection temporarily blocked.',
            },
            { status: 429 }
          );
        }
      }
    } else {
      rateLimitMap.set(ip, { count: 1, startTime: currentTime });
    }

    console.log(`[NEXT.JS] Cleared Firewall. Received valid request from ${ip}...`);
    const body = await request.json();

    if (!body.query || typeof body.query !== 'string') {
      return NextResponse.json({ error: 'Invalid query payload' }, { status: 400 });
    }

    console.log(
      `[NEXT.JS] Forwarding to Python: "${body.query.substring(0, 30)}..." with K=${body.k_retrieval}`
    );

    const backendUrl = 'http://ctia-backend:5000/api/v1/query';
    const flaskResponse = await forwardQueryToBackend(
      {
        query: body.query.trim(),
        history: Array.isArray(body.history) ? body.history : [],
        k_retrieval: body.k_retrieval || 15,
        n_attack: body.n_attack || 4,
        n_mitigation: body.n_mitigation || 2,
      },
      backendUrl
    );

    let parsedData;
    try {
      parsedData = JSON.parse(flaskResponse.body);
    } catch {
      parsedData = {
        error: 'Backend returned a non-JSON response.',
        status: flaskResponse.statusCode,
        details: flaskResponse.body.substring(0, 250),
      };
      console.error(
        `[NEXT.JS] Backend HTML Error: ${flaskResponse.body.substring(0, 100)}`
      );
    }

    if (flaskResponse.statusCode < 200 || flaskResponse.statusCode >= 300) {
      return NextResponse.json(parsedData, { status: flaskResponse.statusCode });
    }

    return NextResponse.json(parsedData, { status: 200 });
  } catch (error) {
    console.error('[NEXT.JS CRITICAL ERROR]:', error);
    return NextResponse.json(
      {
        answer: '> [NETWORK ERROR]: Proxy Node.js failed to contact the Python Backend.',
        status: 'failed',
      },
      { status: 500 }
    );
  }
}