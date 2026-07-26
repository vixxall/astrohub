const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hostname = '0.0.0.0';
const port = process.env.PORT || 3001;
const publicDir = path.join(__dirname, 'site');
const dataDir = path.join(__dirname, 'data');
const dataFile = path.join(dataDir, 'astrohub.json');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp'
};

const TOKEN_SECRET = process.env.ASTROHUB_TOKEN_SECRET || 'astrohub-dev-secret';

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hmac(input) {
  return crypto.createHmac('sha256', TOKEN_SECRET).update(input).digest('base64url');
}

function createToken(payload) {
  const encodedPayload = base64url(JSON.stringify(payload));
  const signature = hmac(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [encodedPayload, signature] = token.split('.');
  if (!encodedPayload || !signature) return null;
  if (hmac(encodedPayload) !== signature) return null;
  try {
    return JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function ensureDataFile() {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(dataFile)) {
    fs.writeFileSync(dataFile, JSON.stringify({
      users: [],
      favorites: {},
      leaderboard: []
    }, null, 2));
  }
}

function readData() {
  ensureDataFile();
  return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
}

function writeData(data) {
  ensureDataFile();
  fs.writeFileSync(dataFile, JSON.stringify(data, null, 2));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function getRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getUserFromRequest(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const payload = verifyToken(token);
  if (!payload?.email) return null;
  return payload;
}
function getAdminEmails() {
  const configuredEmails = String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(['pariharvishal204@gmail.com', ...configuredEmails]));
}

function findUserByEmail(data, email) {
  return data.users.find((item) => item.email === String(email || '').toLowerCase()) || null;
}

function isAdminUser(data, user) {
  if (!user?.email) return false;
  const email = String(user.email).toLowerCase();
  const userRecord = findUserByEmail(data, email);
  const adminEmails = getAdminEmails();
  const hasConfiguredAdmin = adminEmails.length > 0 || data.users.some((item) => ['admin', 'superadmin'].includes(item.role));
  const isFirstUserFallback = !hasConfiguredAdmin && data.users[0]?.email === email;
  return adminEmails.includes(email) || ['admin', 'superadmin'].includes(userRecord?.role) || isFirstUserFallback;
}

function publicUser(userRecord, data) {
  const favorites = data.favorites[userRecord.email] || {};
  return {
    id: userRecord.id,
    firstName: userRecord.firstName,
    lastName: userRecord.lastName,
    email: userRecord.email,
    role: userRecord.role || 'user',
    isAdmin: isAdminUser(data, userRecord),
    createdAt: userRecord.createdAt,
    favoritesCount: Object.keys(favorites).length
  };
}

function normalizeKey(key) {
  return String(key || '').trim();
}

function getFavoritesBucket(data, email) {
  if (!data.favorites[email]) data.favorites[email] = {};
  return data.favorites[email];
}

function getLeaderboardList(data) {
  if (!Array.isArray(data.leaderboard)) data.leaderboard = [];
  return data.leaderboard;
}

function safePathFromUrl(requestPath) {
  if (requestPath === '/') return '/index.html';
  const normalized = path.normalize(decodeURIComponent(requestPath)).replace(/^(\.\.[\\/])+/, '');
  return normalized;
}

function serveStatic(req, res, requestPath) {
  const safePath = safePathFromUrl(requestPath);
  const filePath = path.join(publicDir, safePath);

  if (!filePath.startsWith(publicDir)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = mimeTypes[ext] || 'application/octet-stream';
    fs.readFile(filePath, (readErr, data) => {
      if (readErr) return sendText(res, 500, 'Server Error');
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  });
}

function handleApi(req, res, parsedUrl) {
  const data = readData();
  const user = getUserFromRequest(req);
  const requestPath = parsedUrl.pathname;

  if (requestPath === '/api/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (requestPath === '/api/nasa/apod' && req.method === 'GET') {
    const apiKey = process.env.NASA_API_KEY || 'DEMO_KEY';
    let nasaUrl = `https://api.nasa.gov/planetary/apod?api_key=${apiKey}`;
    const date = parsedUrl.searchParams.get('date');
    if (date) nasaUrl += `&date=${encodeURIComponent(date)}`;

    https.get(nasaUrl, (nasaRes) => {
      let body = '';
      nasaRes.on('data', (chunk) => { body += chunk; });
      nasaRes.on('end', () => {
        // If NASA returns an error, provide a fallback
        if (nasaRes.statusCode !== 200) {
          console.error('NASA API error:', nasaRes.statusCode, body);
          sendJson(res, 200, {
            error: 'NASA API limit reached',
            fallback: true,
            title: 'Cosmic Nebula',
            date: date || new Date().toISOString().split('T')[0],
            explanation: 'NASA API rate limit exceeded. Please try again later or add your NASA API key.',
            media_type: 'image',
            url: 'images/nebula.png',
            hdurl: 'images/nebula.png'
          });
          return;
        }
        res.writeHead(nasaRes.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(body);
      });
    }).on('error', (err) => {
      console.error('NASA API request error:', err);
      sendJson(res, 200, {
        error: 'Failed to fetch NASA APOD',
        fallback: true,
        title: 'Cosmic Nebula',
        date: date || new Date().toISOString().split('T')[0],
        explanation: 'Unable to connect to NASA API. Please check your internet connection.',
        media_type: 'image',
        url: 'images/nebula.png',
        hdurl: 'images/nebula.png'
      });
    });
    return;
  }

  if (requestPath === '/api/auth/register' && req.method === 'POST') {
    return getRequestBody(req)
      .then((body) => {
        const firstName = String(body.firstName || '').trim();
        const lastName = String(body.lastName || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!firstName || !email || !password) {
          return sendJson(res, 400, { error: 'First name, email, and password are required.' });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
        }
        if (data.users.some((item) => item.email === email)) {
          return sendJson(res, 409, { error: 'An account with this email already exists.' });
        }

        const userRecord = {
          id: crypto.randomUUID(),
          firstName,
          lastName,
          email,
          passwordHash: sha256(password),
          createdAt: new Date().toISOString()
        };
        data.users.push(userRecord);
        writeData(data);

        const token = createToken({ email, firstName, lastName, id: userRecord.id });
        sendJson(res, 201, {
          token,
          user: publicUser(userRecord, data)
        });
      })
      .catch((err) => sendJson(res, 400, { error: err.message }));
  }

  if (requestPath === '/api/auth/login' && req.method === 'POST') {
    return getRequestBody(req)
      .then((body) => {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const userRecord = data.users.find((item) => item.email === email);

        if (!userRecord || userRecord.passwordHash !== sha256(password)) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }

        const token = createToken({
          email: userRecord.email,
          firstName: userRecord.firstName,
          lastName: userRecord.lastName,
          id: userRecord.id
        });

        sendJson(res, 200, {
          token,
          user: publicUser(userRecord, data)
        });
      })
      .catch((err) => sendJson(res, 400, { error: err.message }));
  }


  if (requestPath === '/api/admin/me' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
    return sendJson(res, 200, { isAdmin: isAdminUser(data, user) });
  }

  if (requestPath === '/api/admin/overview' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
    if (!isAdminUser(data, user)) return sendJson(res, 403, { error: 'Admin access required' });

    const users = data.users.map((item) => publicUser(item, data));
    const leaderboard = getLeaderboardList(data)
      .slice()
      .sort((a, b) => b.score - a.score)
      .slice(0, 25);
    const totalFavorites = Object.values(data.favorites || {})
      .reduce((sum, bucket) => sum + Object.keys(bucket || {}).length, 0);
    const recentUsers = users
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, 8);

    return sendJson(res, 200, {
      stats: {
        users: users.length,
        favorites: totalFavorites,
        leaderboardEntries: getLeaderboardList(data).length,
        admins: users.filter((item) => item.isAdmin).length
      },
      users,
      recentUsers,
      leaderboard
    });
  }
  if (requestPath === '/api/favorites' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
    const favorites = getFavoritesBucket(data, user.email);
    return sendJson(res, 200, favorites);
  }

  if (requestPath === '/api/favorites' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
    return getRequestBody(req)
      .then((body) => {
        const key = normalizeKey(body.key);
        if (!key) return sendJson(res, 400, { error: 'Favorite key is required.' });
        const favorites = getFavoritesBucket(data, user.email);
        favorites[key] = {
          type: body.type || '',
          name: body.name || '',
          image: body.image || '',
          subtitle: body.subtitle || '',
          link: body.link || ''
        };
        writeData(data);
        sendJson(res, 200, favorites);
      })
      .catch((err) => sendJson(res, 400, { error: err.message }));
  }

  const favoriteMatch = requestPath.match(/^\/api\/favorites\/(.+)$/);
  if (favoriteMatch && req.method === 'DELETE') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
    const key = normalizeKey(decodeURIComponent(favoriteMatch[1]));
    const favorites = getFavoritesBucket(data, user.email);
    delete favorites[key];
    writeData(data);
    return sendJson(res, 200, favorites);
  }

  if (requestPath === '/api/leaderboard' && req.method === 'GET') {
    const leaderboard = getLeaderboardList(data)
      .slice()
      .sort((a, b) => b.score - a.score)
      .slice(0, 10);
    return sendJson(res, 200, { leaderboard });
  }

  if (requestPath === '/api/leaderboard' && req.method === 'POST') {
    return getRequestBody(req)
      .then((body) => {
        const callsign = String(body.callsign || '').trim().toUpperCase() || 'PILOT-AH';
        const score = Number(body.score || 0);
        const topic = String(body.topic || 'All').trim();
        const leaderboard = getLeaderboardList(data);
        leaderboard.push({
          callsign,
          score,
          topic,
          submittedAt: new Date().toISOString(),
          submittedBy: user?.email || null
        });
        leaderboard.sort((a, b) => b.score - a.score);
        data.leaderboard = leaderboard.slice(0, 10);
        writeData(data);
        sendJson(res, 200, { leaderboard: data.leaderboard });
      })
      .catch((err) => sendJson(res, 400, { error: err.message }));
  }

  sendJson(res, 404, { error: 'Not Found' });
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (parsedUrl.pathname.startsWith('/api/')) {
    return handleApi(req, res, parsedUrl);
  }
  return serveStatic(req, res, parsedUrl.pathname);
});

server.listen(port, hostname, () => {
  console.log(`Astro Hub is running at http://${hostname}:${port}`);
});
