'use strict';

const SESSION_TOKEN_KEY = 'libtrackToken';
const SESSION_USER_KEY = 'libtrackUser';

function getToken() {
  return localStorage.getItem(SESSION_TOKEN_KEY) || '';
}

function getStoredUser() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_USER_KEY) || 'null');
  } catch {
    return null;
  }
}

function saveSession(token, user) {
  localStorage.setItem(SESSION_TOKEN_KEY, token);
  localStorage.setItem(SESSION_USER_KEY, JSON.stringify(user));
}

function clearSession() {
  localStorage.removeItem(SESSION_TOKEN_KEY);
  localStorage.removeItem(SESSION_USER_KEY);
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  let response;
  try {
    response = await fetch(url, { ...options, headers });
  } catch {
    throw new Error('Cannot reach the Libtrack server. Make sure npm start is still running.');
  }

  let data = {};
  try {
    data = await response.json();
  } catch {
    data = { message: 'The server returned an invalid response.' };
  }

  if (response.status === 401 && url !== '/api/login') {
    clearSession();
    window.location.href = '/login/login.html';
    throw new Error(data.message || 'Please log in again.');
  }

  if (!response.ok) throw new Error(data.message || 'Request failed.');
  return data;
}

function requireUser(role = null) {
  const token = getToken();
  const user = getStoredUser();
  if (!token || !user) {
    window.location.href = '/login/login.html';
    return null;
  }
  if (role && user.role !== role) {
    window.location.href = user.role === 'librarian' ? '/librarian/dashboard.html' : '/student/dashboard.html';
    return null;
  }
  return user;
}

async function logout() {
  try {
    if (getToken()) await apiFetch('/api/logout', { method: 'POST', body: '{}' });
  } catch {
    // Local logout still works if the server is temporarily unavailable.
  } finally {
    clearSession();
    window.location.href = '/login/login.html';
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  })[character]);
}

function todayISO() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}
