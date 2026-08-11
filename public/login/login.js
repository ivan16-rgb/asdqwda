'use strict';

const existingUser = getStoredUser();
if (getToken() && existingUser) {
  window.location.href = existingUser.role === 'librarian' ? '/librarian/dashboard.html' : '/student/dashboard.html';
}

const form = document.getElementById('loginForm');
const button = document.getElementById('loginButton');
const message = document.getElementById('loginMessage');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  message.textContent = '';
  message.classList.remove('success');
  button.disabled = true;
  button.textContent = 'Logging in...';

  try {
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: document.getElementById('username').value.trim(),
        password: document.getElementById('password').value
      })
    });
    saveSession(data.token, data.user);
    window.location.href = data.user.role === 'librarian' ? '/librarian/dashboard.html' : '/student/dashboard.html';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Log in';
  }
});
