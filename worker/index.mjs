import { assets } from './assets.mjs';

const encode = new TextEncoder();
const cookieName = '__Host-oai_account';
const lifetime = 60 * 60 * 24 * 14;
const cookie = (value, age) => `${cookieName}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const random = size => hex(crypto.getRandomValues(new Uint8Array(size)));
const digest = async text => hex(await crypto.subtle.digest('SHA-256', encode.encode(text)));
const now = () => Math.floor(Date.now() / 1000);
const validEmail = email => email.length <= 254 &&
  /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(email);
const accountIdentity = 'accounts.username, accounts.display_name, ' +
  'EXISTS (SELECT 1 FROM academic_profiles WHERE academic_profiles.account_id = accounts.id) AS has_profile';

function json(payload, status = 200, sessionCookie) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (sessionCookie) headers['Set-Cookie'] = sessionCookie;
  return Response.json(payload, { status, headers });
}

async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encode.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: encode.encode(salt), iterations: 100000, hash: 'SHA-256'
  }, key, 256);
  return hex(bits);
}

function equalHash(actual, expected) {
  let difference = actual.length ^ expected.length;
  for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function sessionToken(request) {
  return request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-oai_account=([a-f0-9]{64})(?:;|$)/)?.[1];
}

async function currentSession(request, db) {
  const token = sessionToken(request);
  return token && db.prepare('SELECT account_id FROM account_sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await digest(token), now()).first();
}

function publicUser(account) {
  return {
    username: account.username,
    displayName: account.display_name || account.username,
    hasProfile: Boolean(account.has_profile)
  };
}

async function beginSession(db, request, account) {
  const oldToken = sessionToken(request);
  if (oldToken) await db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').bind(await digest(oldToken)).run();
  const token = random(32);
  await db.prepare('INSERT INTO account_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)')
    .bind(await digest(token), account.id, now() + lifetime).run();
  return json({ user: publicUser(account) }, 200, cookie(token, lifetime));
}

async function limit(db, bucket, maximum) {
  const window = Math.floor(now() / 900);
  const row = await db.prepare(
    'INSERT INTO auth_limits (bucket, "window", attempts) VALUES (?, ?, 1) ' +
    'ON CONFLICT(bucket) DO UPDATE SET attempts = CASE ' +
    'WHEN auth_limits."window" = excluded."window" THEN auth_limits.attempts + 1 ELSE 1 END, ' +
    '"window" = excluded."window" RETURNING attempts'
  ).bind(bucket, window).first();
  return row.attempts > maximum;
}

async function requestPasswordReset(db, env, url, email) {
  if (await limit(db, 'reset-email:' + await digest(email), 3)) return;
  const account = await db.prepare('SELECT id, email FROM accounts WHERE email = ?').bind(email).first();
  if (!account) return;
  const token = random(32);
  const tokenHash = await digest(token);
  await db.prepare('DELETE FROM password_resets WHERE expires_at <= ?').bind(now()).run();
  await db.prepare('INSERT INTO password_resets (token_hash, account_id, expires_at) VALUES (?, ?, ?)')
    .bind(tokenHash, account.id, now() + 1800).run();
  const link = new URL('/#/reset-password?token=' + token, url.origin).href;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.RESET_FROM_EMAIL,
        to: [account.email],
        subject: 'Reset your OpportunityAI password',
        text: 'Open this single-use link within 30 minutes to set a new password:\n\n' + link +
          '\n\nIf you did not request a password reset, you can ignore this email.'
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error('Email provider rejected the request');
  } catch {
    await db.prepare('DELETE FROM password_resets WHERE token_hash = ?').bind(tokenHash).run();
    console.warn('Password reset email could not be sent.');
  }
}

async function resetPassword(db, token, password) {
  const invalid = () => json({ error: 'This reset link is invalid or expired. Request a new link.' }, 400);
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return invalid();
  const tokenHash = await digest(token);
  const account = await db.prepare('SELECT account_id FROM password_resets WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash, now()).first();
  if (!account) return invalid();
  const salt = random(16);
  const hash = await passwordHash(password, salt);
  const activeToken = 'SELECT account_id FROM password_resets WHERE token_hash = ? AND expires_at > ?';
  const timestamp = now();
  const [update] = await db.batch([
    db.prepare('UPDATE accounts SET salt = ?, password_hash = ? WHERE id = (' + activeToken + ')')
      .bind(salt, hash, tokenHash, timestamp),
    db.prepare('DELETE FROM account_sessions WHERE account_id = (' + activeToken + ')')
      .bind(tokenHash, timestamp),
    db.prepare('DELETE FROM password_resets WHERE account_id = (' + activeToken + ')')
      .bind(tokenHash, timestamp)
  ]);
  if (update.meta.changes !== 1) return invalid();
  return json({ user: null }, 200, cookie('', 0));
}

async function academicProfile(request, url, db) {
  if (!['GET', 'POST'].includes(request.method)) return json({error:'Method not allowed.'}, 405);
  if (request.method === 'POST' && (request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')) {
    return json({error:'Request not allowed.'}, 403);
  }
  const session = await currentSession(request, db);
  if (!session) return json({error:'Log in to access your academic profile.'}, 401);
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT profile_json FROM academic_profiles WHERE account_id = ?')
      .bind(session.account_id).first();
    return json({profile:row ? JSON.parse(row.profile_json) : null});
  }
  const raw = await request.text();
  if (raw.length > 8192) return json({error:'Profile is too large.'}, 413);
  let fields;
  try { fields = JSON.parse(raw); } catch { return json({error:'Invalid form data.'}, 400); }
  const limits = {degreeLevel:32, major:120, studyYear:40, skills:350, languages:200, interests:350};
  const profile = {};
  for (const [key, limit] of Object.entries(limits)) {
    const field = typeof fields?.[key] === 'string' ? fields[key].trim() : '';
    if (!field || field.length > limit) return json({error:'Complete all six profile fields within their length limits.'}, 400);
    profile[key] = field;
  }
  if (!['Secondary school', 'Associate degree', 'Bachelor’s', 'Master’s', 'Doctorate', 'Other'].includes(profile.degreeLevel)) {
    return json({error:'Select a valid degree level.'}, 400);
  }
  await db.prepare('INSERT INTO academic_profiles (account_id, profile_json) VALUES (?, ?) ' +
    'ON CONFLICT(account_id) DO UPDATE SET profile_json = excluded.profile_json')
    .bind(session.account_id, JSON.stringify(profile)).run();
  return json({profile});
}

const preferenceValues = {
  destination: ['multiple', 'france', 'hungary', 'uk', 'china'],
  type: ['scholarship', 'exchange', 'internship', 'workshop', 'selection-camp'],
  funding: ['full', 'support', 'unspecified']
};

async function opportunityPreferences(request, url, db) {
  if (!['GET', 'POST'].includes(request.method)) return json({error:'Method not allowed.'}, 405);
  if (request.method === 'POST' && (request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')) {
    return json({error:'Request not allowed.'}, 403);
  }
  const session = await currentSession(request, db);
  if (!session) return json({error:'Log in to save your preferences.'}, 401);
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT preferences_json FROM opportunity_preferences WHERE account_id = ?')
      .bind(session.account_id).first();
    return json({preferences:row ? JSON.parse(row.preferences_json) : null});
  }
  const raw = await request.text();
  if (raw.length > 1024) return json({error:'Preferences are too large.'}, 413);
  let values;
  try { values = JSON.parse(raw); } catch { return json({error:'Invalid form data.'}, 400); }
  if (!values || typeof values !== 'object' || Array.isArray(values)) return json({error:'Invalid preferences.'}, 400);
  const preferences = {};
  for (const [field, allowed] of Object.entries(preferenceValues)) {
    const value = values[field] ?? '';
    if (value !== '' && !allowed.includes(value)) return json({error:'Choose one of the listed preferences.'}, 400);
    preferences[field] = value;
  }
  await db.prepare('INSERT INTO opportunity_preferences (account_id, preferences_json) VALUES (?, ?) ' +
    'ON CONFLICT(account_id) DO UPDATE SET preferences_json = excluded.preferences_json')
    .bind(session.account_id, JSON.stringify(preferences)).run();
  return json({preferences});
}

async function matchingAnswers(request, url, db) {
  if (!['GET', 'PUT'].includes(request.method)) return json({error:'Method not allowed.'}, 405);
  if (request.method === 'PUT' && (request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')) {
    return json({error:'Request not allowed.'}, 403);
  }
  const session = await currentSession(request, db);
  if (!session) return json({error:'Log in to access your eligibility answers.'}, 401);
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT answers_json FROM matching_answers WHERE account_id = ?')
      .bind(session.account_id).first();
    return json({answers: row ? JSON.parse(row.answers_json) : {}});
  }
  const raw = await request.text();
  if (raw.length > 32768) return json({error:'Eligibility answers are too large.'}, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({error:'Invalid form data.'}, 400); }
  if (!data?.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
    return json({error:'Invalid eligibility answers.'}, 400);
  }
  const answers = Object.entries(data.answers);
  if (answers.length > 40 || answers.some(([key, value]) =>
    !/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(key) || typeof value !== 'string' || value.trim().length > 120)) {
    return json({error:'Enter up to 40 eligibility answers of up to 120 characters each.'}, 400);
  }
  const saved = Object.fromEntries(answers.map(([key, value]) => [key, value.trim()]));
  await db.prepare('INSERT INTO matching_answers (account_id, answers_json) VALUES (?, ?) ' +
    'ON CONFLICT(account_id) DO UPDATE SET answers_json = excluded.answers_json')
    .bind(session.account_id, JSON.stringify(saved)).run();
  return json({answers: saved});
}

async function createAccount(db, data, email, username) {
  if (!validEmail(email)) return json({ error: 'Enter a valid email address.' }, 400);
  if (username && !/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
    return json({ error: 'Use 3 to 24 letters, numbers or underscores for your username.' }, 400);
  }
  let name = '';
  if (data.displayName !== undefined) {
    name = typeof data.displayName === 'string' ? data.displayName.trim() : null;
    if (name === null || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
      return json({ error: 'Enter a name of up to 80 characters.' }, 400);
    }
  }
  if (!name) name = username || email.split('@')[0].replace(/[._-]+/g, ' ').trim().slice(0, 80) || 'Student';
  const usernameKey = username || 'student_' + random(16);
  const salt = random(16);
  const hash = await passwordHash(data.password, salt);
  const created = await db.prepare(
    'INSERT INTO accounts (username, username_key, email, salt, password_hash, display_name) VALUES (?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT DO NOTHING RETURNING id'
  ).bind(usernameKey, usernameKey.toLowerCase(), email, salt, hash, name).first();
  if (created) return json({ created: true }, 201);
  const existing = await db.prepare('SELECT id FROM accounts WHERE email = ?').bind(email).first();
  if (existing) {
    return json({ code: 'email_registered', error: 'This email address is already registered. Sign in instead.' }, 409);
  }
  if (username) return json({ error: 'This username is already in use.' }, 409);
  return json({ error: 'The account could not be created. Please try again.' }, 503);
}

async function auth(request, url, env, ctx) {
  const db = env.DB;
  const path = url.pathname;
  if (path === '/api/auth/profile') return academicProfile(request, url, db);
  if (path === '/api/auth/preferences') return opportunityPreferences(request, url, db);
  if (path === '/api/auth/matching') return matchingAnswers(request, url, db);
  if (path === '/api/auth/session' && request.method === 'GET') {
    const token = sessionToken(request);
    if (!token) return json({ user: null });
    const account = await db.prepare(
      'SELECT ' + accountIdentity + ' FROM account_sessions JOIN accounts ON accounts.id = account_sessions.account_id ' +
      'WHERE account_sessions.token_hash = ? AND account_sessions.expires_at > ?'
    ).bind(await digest(token), now()).first();
    return json({ user: account ? publicUser(account) : null });
  }
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  if (request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    return json({ error: 'Request not allowed.' }, 403);
  }
  if (path === '/api/auth/logout') {
    const token = sessionToken(request);
    if (token) await db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').bind(await digest(token)).run();
    return json({ user: null }, 200, cookie('', 0));
  }
  const signup = path === '/api/auth/signup';
  const forgot = path === '/api/auth/forgot-password';
  const reset = path === '/api/auth/reset-password';
  if (!signup && !forgot && !reset && path !== '/api/auth/login') return json({ error: 'Page not found.' }, 404);
  const raw = await request.text();
  if (raw.length > 2048) return json({ error: 'Request is too large.' }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({ error: 'Invalid form data.' }, 400); }
  const ip = env.CLIENT_IP || request.headers.get('CF-Connecting-IP') || 'unknown';
  if (forgot) {
    if (!env.RESEND_API_KEY || !env.RESET_FROM_EMAIL) {
      return json({ error: 'Password reset email is unavailable right now.' }, 503);
    }
    const email = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (!validEmail(email)) {
      return json({ error: 'Enter a valid email address.' }, 400);
    }
    if (await limit(db, 'reset-ip:' + await digest(ip), 12)) return json({ error: 'Too many attempts. Try again later.' }, 429);
    ctx.waitUntil(requestPasswordReset(db, env, url, email).catch(() => {
      console.warn('Password reset request could not be processed.');
    }));
    return json({ ok: true }, 202);
  }
  if (!data || typeof data.password !== 'string' || data.password.length < 8 || data.password.length > 128) {
    return json({ error: 'Enter a password of 8 to 128 characters.' }, 400);
  }
  if (reset) {
    if (await limit(db, 'reset-use:' + await digest(ip), 20)) return json({ error: 'Too many attempts. Try again later.' }, 429);
    return resetPassword(db, data.token, data.password);
  }
  const field = key => typeof data[key] === 'string' ? data[key].trim() : '';
  const username = field('username');
  const email = field('email').toLowerCase();
  const identifier = field('identifier').toLowerCase() || email;
  if (!signup && (!identifier || identifier.length > 254)) return json({ error: 'Enter your username or email address.' }, 400);
  if (await limit(db, (signup ? 'signup:' : 'login:') + await digest(ip), signup ? 6 : 20)) {
    return json({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
  }
  if (signup) return createAccount(db, data, email, username);
  const account = await db.prepare(
    'SELECT accounts.id, accounts.salt, accounts.password_hash, ' + accountIdentity +
    ' FROM accounts WHERE username_key = ? OR email = ?'
  ).bind(identifier, identifier).first();
  if (await limit(db, 'account:' + await digest(account ? String(account.id) : identifier), 10)) {
    return json({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
  }
  const hash = await passwordHash(data.password, account?.salt || '00000000000000000000000000000000');
  if (!equalHash(hash, account?.password_hash || '0'.repeat(64)) || !account) {
    return json({ error: 'Username, email or password is incorrect.' }, 401);
  }
  return beginSession(db, request, account);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/auth/')) {
      if (!env.DB) return json({ error: 'Account service is unavailable.' }, 503);
      try { return await auth(request, url, env, ctx); }
      catch { return json({ error: 'Account service is unavailable. Please try again.' }, 503); }
    }
    const asset = assets[url.pathname === '/' ? '/index.html' : url.pathname];
    if (!asset) return new Response('Not found', { status: 404 });
    return new Response(Uint8Array.from(atob(asset[1]), char => char.charCodeAt(0)), {
      headers: { 'Content-Type': asset[0], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }
    });
  }
};
