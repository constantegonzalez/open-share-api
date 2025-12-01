import express from 'express';
import { Pool } from 'pg';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { marked } from 'marked';

marked.setOptions({
  gfm: true,
  breaks: true
});

const {
  PGHOST = 'open-share-db',
  PGPORT = 5432,
  PGUSER = 'openshare',
  PGPASSWORD = 'openshare',
  PGDATABASE = 'openshare',
  SHARE_LIFESPAN_DAYS = 7,
  SHARE_BASE_URL = '/share',
  OPENWEBUI_URL = 'http://ep-proxy'
} = process.env;

const pool = new Pool({
  host: PGHOST,
  port: Number(PGPORT),
  user: PGUSER,
  password: PGPASSWORD,
  database: PGDATABASE
});

// Initialize Database Schema with Retry
const initDb = async () => {
  let retries = 10;
  while (retries > 0) {
    try {
      await pool.query(`
      CREATE TABLE IF NOT EXISTS share_shares (
        id            TEXT PRIMARY KEY, -- ULID or UUID
        slug          TEXT UNIQUE NOT NULL,
        publisher_user_id TEXT NOT NULL,
        publisher_email_hash TEXT,
        title         TEXT,
        model         TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        chat_json     JSONB NOT NULL,
        html_snapshot TEXT NOT NULL,
        views         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS share_shares_created_at_idx ON share_shares (created_at);
      CREATE INDEX IF NOT EXISTS share_shares_chat_json_id_idx ON share_shares ((chat_json->>'id'));
      CREATE INDEX IF NOT EXISTS share_shares_publisher_user_id_idx ON share_shares (publisher_user_id);
      `);
      console.log('[open-share-api] Database initialized successfully');
      return;
    } catch (err) {
      console.error(`[open-share-api] Database initialization failed (retries left: ${retries}):`, err.message);
      retries--;
      await new Promise(res => setTimeout(res, 2000));
    }
  }
  console.error('[open-share-api] Could not connect to database after multiple retries. Exiting.');
  process.exit(1);
};

await initDb();

const app = express();
app.use(express.json({ limit: '5mb' }));

const port = process.env.PORT || 3002;

// Load the HTML template once on startup
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const templatePath = join(__dirname, 'share-template.html');
const shareTemplate = readFileSync(templatePath, 'utf-8');

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Optional: simple server-side rendering of messages for the new template
function renderChatHtml(chatData) {
  // Support both flat exports and { chat: { ... } } structure
  const chat = chatData && chatData.chat ? chatData.chat : chatData || {};
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  let html = '';

  for (const msg of messages) {
    if (!msg) continue;
    const role = (msg.role || 'assistant').toLowerCase();
    const safeRole = ['user', 'assistant', 'system'].includes(role)
      ? role
      : 'assistant';

    let content = msg.content;
    if (Array.isArray(content)) {
      content = content
        .map((c) =>
          typeof c === 'string' ? c : (c && (c.text || c.content)) || ''
        )
        .join(' ');
    } else if (content && typeof content === 'object') {
      content = content.text || content.value || JSON.stringify(content);
    }
    if (content == null) content = '';

    const rendered = marked.parse(String(content));

    html += `
      <article class="ow-message ow-message--${safeRole}">
        <header class="ow-message__meta">
          <span class="ow-message__role">${escapeHtml(
      safeRole.toUpperCase()
    )}</span>
        </header>
        <section class="ow-message__body">
          ${rendered}
        </section>
      </article>
    `;
  }

  return html;
}

// Helper function to render the template with data
// Supports old placeholders ({{CHAT_TITLE}}, {{CHAT_DATA}})
// and new ones (<!--CHAT_TITLE-->, <!--CHAT_HTML-->, <!--SHARE_ID-->).
function renderSharePage(chatData, slug) {
  const title = chatData.title || 'Shared Chat';
  const json = JSON.stringify(chatData).replace(/</g, '\u003c'); // safe for inline <script>
  const chatHtml = renderChatHtml(chatData);

  return shareTemplate
    // old template style
    .replace(/{{CHAT_TITLE}}/g, title)
    .replace(/{{CHAT_DATA}}/g, json)
    // new template style
    .replace(/<!--CHAT_TITLE-->/g, escapeHtml(title))
    .replace('<!--CHAT_HTML-->', chatHtml)
    .replace(/<!--SHARE_ID-->/g, slug || '');
}

// Extract user id helper
const extractUserId = (req) => {
  return req.headers['x-user-id'] || req.body?.user_id || 'anonymous';

  return req.headers['x-user-id'] || req.body?.user_id || 'anonymous';
};

const extractMetadata = (payload) => {
  let title = payload.title;
  if (!title && payload.messages && payload.messages.length > 0) {
    // Try to get first user message
    const firstUserMsg = payload.messages.find(m => m.role === 'user');
    if (firstUserMsg) {
      title = firstUserMsg.content.substring(0, 50) + (firstUserMsg.content.length > 50 ? '...' : '');
    }
  }

  let model = payload.model;
  if (!model && payload.messages && payload.messages.length > 0) {
    const firstMsg = payload.messages[0];
    if (firstMsg.metadata && firstMsg.metadata.model) {
      model = firstMsg.metadata.model;
    }
  }

  return { title, model };
};

// Cleanup Job
const runCleanup = async () => {
  try {
    const days = parseInt(SHARE_LIFESPAN_DAYS) || 7;
    console.log(`[Cleanup] Running cleanup for shares older than ${days} days...`);

    // Delete expired
    const deleteRes = await pool.query(
      `DELETE FROM share_shares WHERE created_at < NOW() - INTERVAL '${days} days'`
    );
    if (deleteRes.rowCount > 0) {
      console.log(`[Cleanup] Deleted ${deleteRes.rowCount} expired shares.`);
    }

    // Check for shares expiring in the next 15 minutes
    const expiringRes = await pool.query(
      `SELECT created_at FROM share_shares 
       WHERE created_at > NOW() - INTERVAL '${days} days' 
       AND created_at < NOW() - INTERVAL '${days} days' + INTERVAL '15 minutes' 
       ORDER BY created_at ASC LIMIT 1`
    );

    if (expiringRes.rowCount > 0) {
      const nextExpiry = new Date(expiringRes.rows[0].created_at);
      const expiryTime = new Date(nextExpiry.getTime() + (days * 24 * 60 * 60 * 1000));
      const delay = expiryTime.getTime() - Date.now() + 60000; // +1 minute buffer

      if (delay > 0) {
        console.log(`[Cleanup] Scheduling precise cleanup in ${Math.round(delay / 1000)}s`);
        setTimeout(runCleanup, delay);
      }
    }
  } catch (err) {
    console.error('[Cleanup] Error:', err);
  }
};

// Schedule cleanup every 15 minutes
setInterval(runCleanup, 15 * 60 * 1000);
runCleanup(); // Run on startup

// Routes
const router = express.Router();

// Create Share
router.post('/api/open_shares/:slug', async (req, res) => {
  const slug = req.params.slug;
  const userId = extractUserId(req);
  const payload = req.body || {};

  // Ensure user_id is in payload for template logic
  if (!payload.user_id && userId) {
    payload.user_id = userId;
  }

  // Generate HTML snapshot (using existing + new template placeholders)
  const htmlSnapshot = renderSharePage(payload, slug);

  // Extract metadata
  const { title, model } = extractMetadata(payload);
  const internalId = payload.id || slug; // Use payload ID or slug as fallback ID

  try {
    await pool.query(
      `INSERT INTO share_shares (id, slug, publisher_user_id, title, model, chat_json, html_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (slug) DO UPDATE
       SET chat_json = EXCLUDED.chat_json, 
           html_snapshot = EXCLUDED.html_snapshot,
           title = EXCLUDED.title,
           model = EXCLUDED.model,
           created_at = NOW()`,
      [internalId, slug, userId, title, model, payload, htmlSnapshot]
    );
    console.log(`[open-share-api] Created/Updated share: ${slug} (User: ${userId})`);
    return res.status(201).json({ slug, user_id: userId });
  } catch (err) {
    console.error('Failed to create/update open share', err);
    return res.status(500).json({ error: 'failed_to_create_open_share' });
  }
});

// Get Share (HTML)
const serveShare = async (req, res) => {
  const slug = req.params.slug;

  // Increment views async
  pool
    .query('UPDATE share_shares SET views = views + 1 WHERE slug=$1', [slug])
    .catch((err) => console.error('Failed to update views', err));

  const row = await pool.query('SELECT html_snapshot, chat_json FROM share_shares WHERE slug=$1', [slug]);
  if (row.rowCount === 0) {
    return res.status(404).send('Not found');
  }

  let html = row.rows[0].html_snapshot;
  if (!html) {
    const chatData = row.rows[0].chat_json;
    html = renderSharePage(chatData, slug);
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(html);
};

router.get('/s/:slug', serveShare);

// Clone Share -> create a new chat in Open WebUI
router.post('/api/open_shares/:slug/clone', async (req, res) => {
  const slug = req.params.slug;

  try {
    const result = await pool.query('SELECT chat_json FROM share_shares WHERE slug=$1', [slug]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'not_found' });
    }

    const stored = result.rows[0].chat_json || {};
    const chat = stored && stored.chat ? stored.chat : stored;

    const body = { chat };
    const headers = { 'Content-Type': 'application/json' };

    const authHeader = req.headers['authorization'];
    if (authHeader) {
      headers['Authorization'] = authHeader;
    }

    const resp = await fetch(`${OPENWEBUI_URL}/api/v1/chats/new`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    const text = await resp.text();
    if (!resp.ok) {
      console.error('Open WebUI /api/v1/chats/new failed:', text);
      return res.status(resp.status).json({ error: 'clone_failed', detail: text });
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      console.error('Failed to parse Open WebUI response JSON:', text);
      return res.status(500).json({ error: 'bad_json', detail: text });
    }

    return res.json({ ok: true, chatId: json.id || json.chat_id || null });
  } catch (err) {
    console.error('Failed to clone open share', err);
    return res.status(500).json({ error: 'failed_to_clone_open_share' });
  }
});

// Check Ownership
router.get('/api/open_share_user/:slug', async (req, res) => {
  const slug = req.params.slug;
  const result = await pool.query('SELECT publisher_user_id FROM share_shares WHERE slug=$1', [slug]);
  if (result.rowCount === 0) {
    return res.status(404).json({ error: 'not_found' });
  }
  return res.json({ user_id: result.rows[0].publisher_user_id });
});

// Helper to check if user is admin via Open WebUI
const checkAdmin = async (token) => {
  if (!token) return false;
  try {
    console.log('Checking admin with Open WebUI');
    const res = await fetch(`${OPENWEBUI_URL}/api/v1/auths/`, {
      headers: { 'Authorization': token }
    });
    if (!res.ok) {
      console.log('Open WebUI check failed:', res.status, await res.text());
      return false;
    }
    const user = await res.json();
    console.log('Open WebUI user role:', user.role);
    return user.role === 'admin';
  } catch (e) {
    console.error('Failed to check admin', e);
    return false;
  }
};

// Delete Share
router.delete('/api/open_shares/:slug', async (req, res) => {
  const slug = req.params.slug;
  const userId = extractUserId(req);
  const authHeader = req.headers['authorization'];

  try {
    const row = await pool.query('SELECT publisher_user_id FROM share_shares WHERE slug=$1', [slug]);
    if (row.rowCount === 0) {
      return res.status(404).json({ error: 'not_found' });
    }

    const publisherId = row.rows[0].publisher_user_id;
    let authorized = false;

    // Check ownership
    if (publisherId && userId && publisherId === userId) {
      authorized = true;
    }

    // Check admin if not owner
    if (!authorized && authHeader) {
      authorized = await checkAdmin(authHeader);
    }

    if (!authorized) {
      return res.status(403).json({ error: 'forbidden' });
    }

    await pool.query('DELETE FROM share_shares WHERE slug=$1', [slug]);
    res.json({ success: true });
  } catch (err) {
    console.error('Failed to delete open share', err);
    res.status(500).json({ error: 'failed_to_delete_open_share' });
  }
});

// List User Shares
router.get('/api/open_shares/user/:user_id', async (req, res) => {
  const userId = req.params.user_id;
  const requesterId = extractUserId(req);

  if (requesterId && requesterId !== userId) {
    return res.status(403).json({ error: 'forbidden' });
  }

  try {
    const result = await pool.query(
      `SELECT 
        slug as chat_id, 
        title, 
        chat_json->>'id' as internal_id,
        created_at,
        views
       FROM share_shares 
       WHERE publisher_user_id=$1 
       ORDER BY created_at DESC`,
      [userId]
    );
    return res.json(result.rows);
  } catch (err) {
    console.error('Failed to list user shares', err);
    return res.status(500).json({ error: 'failed_to_list_shares' });
  }
});

// Increment Views Endpoint
router.post('/api/views/:slug', async (req, res) => {
  const slug = req.params.slug;
  try {
    await pool.query('UPDATE share_shares SET views = views + 1 WHERE slug=$1', [slug]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Failed to increment views', err);
    return res.status(500).json({ error: 'failed' });
  }
});

// Mount the router
app.use(SHARE_BASE_URL, router);
// Also mount at root for internal calls or if SHARE_BASE_URL is /
if (SHARE_BASE_URL !== '/') {
  app.use('/', router);
}

app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.listen(port, () => {
  console.log(`open-share-service listening on ${port}`);
});
