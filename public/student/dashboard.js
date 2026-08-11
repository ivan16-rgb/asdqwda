'use strict';

const currentUser = requireUser('student');
if (!currentUser) throw new Error('Student login required.');

const state = { books: [], borrowings: [], summary: null };
const viewMap = { overview: 'overviewView', catalog: 'catalogView', loans: 'loansView' };
const titleMap = { overview: 'Student overview', catalog: 'Book catalog', loans: 'My borrowings' };

const userName = document.getElementById('userName');
userName.textContent = currentUser.fullName || currentUser.username;
document.getElementById('userMeta').textContent = [currentUser.studentNumber, currentUser.section].filter(Boolean).join(' · ') || 'Student account';
document.getElementById('avatar').textContent = (currentUser.fullName || 'S').charAt(0).toUpperCase();
document.getElementById('logoutButton').addEventListener('click', logout);

function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast${isError ? ' error' : ''}`;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.add('hidden'), 2800);
}

function switchView(viewName) {
  Object.values(viewMap).forEach((id) => document.getElementById(id).classList.remove('active'));
  document.getElementById(viewMap[viewName]).classList.add('active');
  document.querySelectorAll('[data-view]').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === viewName);
  });
  document.getElementById('pageTitle').textContent = titleMap[viewName];
}

document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.view)));
document.querySelectorAll('[data-open-view]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.openView)));

async function loadEverything() {
  try {
    const [summaryData, booksData, borrowingsData, categoriesData] = await Promise.all([
      apiFetch('/api/student/summary'),
      apiFetch('/api/books'),
      apiFetch('/api/my-borrowings'),
      apiFetch('/api/categories')
    ]);
    state.summary = summaryData.summary;
    state.books = booksData.books;
    state.borrowings = borrowingsData.borrowings;
    renderStats();
    renderOverview();
    populateCategories(categoriesData.categories);
    renderCatalog();
    renderLoans();
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderStats() {
  const summary = state.summary;
  const cards = [
    ['Available copies', summary.availableCopies, `${summary.titles} book titles`],
    ['Active borrowings', summary.active, 'Books currently with you'],
    ['Overdue', summary.overdue, summary.overdue ? 'Please return soon' : 'No overdue books'],
    ['Completed returns', summary.returned, 'Borrowing history']
  ];
  document.getElementById('statsGrid').innerHTML = cards.map((card) => `
    <article class="stat-card"><span>${card[0]}</span><strong>${card[1]}</strong><small>${card[2]}</small></article>
  `).join('');
}

function renderOverview() {
  const active = state.borrowings.filter((item) => item.status === 'borrowed').slice(0, 5);
  document.getElementById('activePreview').innerHTML = active.length ? active.map((item) => `
    <div class="compact-item">
      <div><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.category)} · due ${escapeHtml(item.dueDate)}</span></div>
      <span class="badge ${item.isOverdue ? 'overdue' : 'borrowed'}">${item.isOverdue ? 'Overdue' : 'Borrowed'}</span>
    </div>
  `).join('') : '<div class="empty">You have no active borrowed books.</div>';
}

function populateCategories(categories) {
  const select = document.getElementById('catalogCategory');
  const current = select.value;
  select.innerHTML = '<option value="">All categories</option>' + categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join('');
  select.value = current;
}

function renderCatalog() {
  const query = document.getElementById('catalogSearch').value.trim().toLowerCase();
  const category = document.getElementById('catalogCategory').value;
  const activeBookIds = new Set(state.borrowings.filter((item) => item.status === 'borrowed').map((item) => Number(item.bookId)));
  const books = state.books.filter((book) => {
    const matchesSearch = !query || [book.title, book.author, book.category, book.accessionNumber].some((value) => String(value || '').toLowerCase().includes(query));
    return matchesSearch && (!category || book.category === category);
  });

  document.getElementById('catalogGrid').innerHTML = books.map((book) => {
    const available = Number(book.availableCopies);
    const alreadyBorrowed = activeBookIds.has(Number(book.id));
    const disabled = available < 1 || alreadyBorrowed;
    const buttonText = alreadyBorrowed ? 'Already borrowed' : available < 1 ? 'Unavailable' : 'Borrow book';
    return `
      <article class="book-card">
        <div class="book-icon">📘</div>
        <h3>${escapeHtml(book.title)}</h3>
        <p>${escapeHtml(book.author || 'Unknown author')}</p>
        <p>${escapeHtml(book.category)} · ${escapeHtml(book.accessionNumber)}</p>
        <div class="book-meta">
          <span class="badge ${available > 0 ? 'available' : 'unavailable'}">${available}/${book.totalCopies} available</span>
          <button class="primary borrow-book" data-id="${book.id}" type="button" ${disabled ? 'disabled' : ''}>${buttonText}</button>
        </div>
      </article>
    `;
  }).join('');
  document.getElementById('catalogEmpty').classList.toggle('hidden', books.length > 0);
}

function renderLoans() {
  const query = document.getElementById('loanSearch').value.trim().toLowerCase();
  const status = document.getElementById('loanStatus').value;
  const rows = state.borrowings.filter((item) => {
    const matchesSearch = !query || [item.title, item.author, item.category, item.accessionNumber].some((value) => String(value || '').toLowerCase().includes(query));
    let matchesStatus = status === 'all' || item.status === status;
    if (status === 'overdue') matchesStatus = Boolean(item.isOverdue);
    return matchesSearch && matchesStatus;
  });

  document.getElementById('loansTableBody').innerHTML = rows.map((item) => {
    const statusClass = item.isOverdue ? 'overdue' : item.status;
    const statusLabel = item.isOverdue ? 'Overdue' : item.status === 'borrowed' ? 'Borrowed' : 'Returned';
    return `
      <tr>
        <td class="primary-cell"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.author || 'Unknown author')} · ${escapeHtml(item.category)}</span></td>
        <td>${escapeHtml(item.borrowedAt)}</td>
        <td>${escapeHtml(item.dueDate)}</td>
        <td><span class="badge ${statusClass}">${statusLabel}</span></td>
        <td>${item.status === 'borrowed' ? `<button class="action return return-book" data-id="${item.id}" type="button">Return</button>` : `<span>${escapeHtml(item.returnedAt || 'Completed')}</span>`}</td>
      </tr>
    `;
  }).join('');
  document.getElementById('loansEmpty').classList.toggle('hidden', rows.length > 0);
}

document.getElementById('catalogSearch').addEventListener('input', renderCatalog);
document.getElementById('catalogCategory').addEventListener('change', renderCatalog);
document.getElementById('loanSearch').addEventListener('input', renderLoans);
document.getElementById('loanStatus').addEventListener('change', renderLoans);

document.getElementById('catalogGrid').addEventListener('click', async (event) => {
  const button = event.target.closest('.borrow-book');
  if (!button || button.disabled) return;
  const book = state.books.find((item) => Number(item.id) === Number(button.dataset.id));
  if (!book || !window.confirm(`Borrow “${book.title}” for 7 days?`)) return;

  button.disabled = true;
  button.textContent = 'Saving...';
  try {
    const data = await apiFetch('/api/borrowings', {
      method: 'POST',
      body: JSON.stringify({ bookId: Number(book.id), borrowDate: todayISO() })
    });
    showToast(data.message);
    await loadEverything();
  } catch (error) {
    showToast(error.message, true);
    button.disabled = false;
    button.textContent = 'Borrow book';
  }
});

document.getElementById('loansTableBody').addEventListener('click', async (event) => {
  const button = event.target.closest('.return-book');
  if (!button || !window.confirm('Return this book now?')) return;
  button.disabled = true;
  try {
    const data = await apiFetch('/api/returns', {
      method: 'POST',
      body: JSON.stringify({ borrowingId: Number(button.dataset.id) })
    });
    showToast(data.message);
    await loadEverything();
  } catch (error) {
    showToast(error.message, true);
    button.disabled = false;
  }
});

loadEverything();
