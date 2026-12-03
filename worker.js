
/**
 * Telegram Expense Recorder
 * Telegram → Cloudflare Worker → Google Apps Script
 */

export default {
  async fetch(request, env) {
    // 1. Validate HTTP method
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    // 2. Validate Telegram webhook secret
    const supplied = request.headers.get(
      'X-Telegram-Bot-Api-Secret-Token'
    );

    if (
      !supplied ||
      supplied !== env.TELEGRAM_WEBHOOK_SECRET
    ) {
      return new Response('Unauthorized', { status: 401 });
    }

    // 3. Parse Telegram update
    let update;

    try {
      update = await request.json();
    } catch {
      return new Response('Bad JSON', { status: 400 });
    }

    // 4. Validate required environment variables
    if (!env.APPS_SCRIPT_URL || !env.INTERNAL_SECRET) {
      console.error('Missing Apps Script configuration');

      return new Response('Worker configuration error', {
        status: 500
      });
    }

    // 5. Relay to Apps Script
    try {
      const response = await fetch(env.APPS_SCRIPT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          secret: env.INTERNAL_SECRET,
          update: update
        }),
        redirect: 'follow'
      });

      const responseText = await response.text();

      console.log('Apps Script status:', response.status);
      console.log('Apps Script response:', responseText.slice(0, 1000));

      if (!response.ok) {
        return new Response('Apps Script relay failed', {
          status: 502
        });
      }

      return new Response('OK', { status: 200 });

    } catch (error) {
      console.error('Apps Script relay error:', error);

      return new Response('Apps Script connection failed', {
        status: 502
      });
    }
  }
};
