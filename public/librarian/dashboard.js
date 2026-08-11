'use strict';

const currentUser = requireUser('librarian');
if (!currentUser) throw new Error('Librarian login required.');

const state = { stats: null, books: [], borrowings: [], students: [], categories: [] };
const viewMap = {
  overview: 'overviewView',
  books: 'booksView',
  borrowings: 'borrowingsView',
  students: 'studentsView'
};
const titleMap = {
  overview: 'Library overview',
  books: 'Book management',
  borrowings: 'Borrowing records',
  students: 'Student accounts'
};

function isOverdue(record) {
  return Number(record.isOverdue) === 1;
}

document.getElementById('userName').textContent = currentUser.fullName || currentUser.username;
document.getElementById('avatar').textContent = (currentUser.fullName || 'L').charAt(0).toUpperCase();
document.getElementById('logoutButton').addEventListener('click', logout);

function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast${isError ? ' error' : ''}`;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.add('hidden'), 2800);
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

document.querySelectorAll('.close-modal').forEach((button) => {
  button.addEventListener('click', () => closeModal(button.dataset.modal));
});
document.querySelectorAll('.modal').forEach((modal) => {
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal(modal.id);
  });
});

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
    const [statsData, booksData, categoriesData, studentsData, borrowingsData] = await Promise.all([
      apiFetch('/api/librarian/stats'),
      apiFetch('/api/books'),
      apiFetch('/api/categories'),
      apiFetch('/api/librarian/students'),
      apiFetch('/api/librarian/borrowings')
    ]);
    state.stats = statsData.stats;
    state.books = booksData.books;
    state.categories = categoriesData.categories;
    state.students = studentsData.students;
    state.borrowings = borrowingsData.borrowings;
    populateCategoryFilters();
    renderStats();
    renderAvailability();
    renderOverduePreview();
    renderBooks();
    renderBorrowings();
    renderStudents();
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderStats() {
  const stats = state.stats;
  const cards = [
    ['Book titles', stats.titles, `${stats.totalCopies} total copies`],
    ['Available copies', stats.availableCopies, 'Ready for checkout'],
    ['Active borrowings', stats.active, `${stats.overdue} overdue`],
    ['Student accounts', stats.students, `${stats.returned} completed returns`]
  ];
  document.getElementById('statsGrid').innerHTML = cards.map((card) => `
    <article class="stat-card"><span>${card[0]}</span><strong>${card[1]}</strong><small>${card[2]}</small></article>
  `).join('');
}

function renderAvailability() {
  const grouped = new Map();
  state.books.forEach((book) => {
    if (!grouped.has(book.category)) grouped.set(book.category, { total: 0, available: 0 });
    const group = grouped.get(book.category);
    group.total += Number(book.totalCopies);
    group.available += Number(book.availableCopies);
  });

  const entries = [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 8);
  document.getElementById('availabilitySummary').innerHTML = entries.length ? entries.map(([category, values]) => {
    const percent = values.total ? Math.round((values.available / values.total) * 100) : 0;
    return `<div class="availability-row"><span>${escapeHtml(category)}</span><div class="bar"><span style="width:${percent}%"></span></div><strong>${values.available}/${values.total}</strong></div>`;
  }).join('') : '<div class="empty">No books have been added yet.</div>';
}

function renderOverduePreview() {
  const rows = state.borrowings.filter(isOverdue).slice(0, 5);
  document.getElementById('overduePreview').innerHTML = rows.length ? rows.map((record) => `
    <div class="compact-item">
      <div><strong>${escapeHtml(record.fullName)}</strong><span>${escapeHtml(record.title)} · due ${escapeHtml(record.dueDate)}</span></div>
      <span class="badge overdue">Overdue</span>
    </div>
  `).join('') : '<div class="empty">No overdue books.</div>';
}

function populateCategoryFilters() {
  ['bookCategoryFilter', 'borrowingCategoryFilter'].forEach((id) => {
    const select = document.getElementById(id);
    const current = select.value;
    select.innerHTML = '<option value="">All categories</option>' + state.categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join('');
    select.value = current;
  });
}

function renderBooks() {
  const query = document.getElementById('bookSearch').value.trim().toLowerCase();
  const category = document.getElementById('bookCategoryFilter').value;
  const rows = state.books.filter((book) => {
    const matchesSearch = !query || [book.title, book.author, book.accessionNumber, book.category].some((value) => String(value || '').toLowerCase().includes(query));
    return matchesSearch && (!category || book.category === category);
  });

  document.getElementById('booksTableBody').innerHTML = rows.map((book) => {
    const available = Number(book.availableCopies);
    const total = Number(book.totalCopies);
    const statusClass = available === 0 ? 'unavailable' : available <= Math.max(1, Math.floor(total * 0.25)) ? 'low' : 'available';
    const statusLabel = available === 0 ? 'Unavailable' : statusClass === 'low' ? 'Low stock' : 'Available';
    return `
      <tr>
        <td class="primary-cell"><strong>${escapeHtml(book.title)}</strong><span>${escapeHtml(book.author || 'Unknown author')}</span></td>
        <td>${escapeHtml(book.accessionNumber)}</td>
        <td>${escapeHtml(book.category)}</td>
        <td>${available} / ${total}</td>
        <td><span class="badge ${statusClass}">${statusLabel}</span></td>
        <td><div class="actions"><button class="action edit edit-book" data-id="${book.id}" type="button">Edit</button><button class="action delete delete-book" data-id="${book.id}" type="button">Delete</button></div></td>
      </tr>
    `;
  }).join('');
  document.getElementById('booksEmpty').classList.toggle('hidden', rows.length > 0);
}

function renderBorrowings() {
  const query = document.getElementById('borrowingSearch').value.trim().toLowerCase();
  const status = document.getElementById('borrowingStatusFilter').value;
  const category = document.getElementById('borrowingCategoryFilter').value;
  const rows = state.borrowings.filter((record) => {
    const matchesSearch = !query || [record.fullName, record.studentNumber, record.section, record.title, record.accessionNumber].some((value) => String(value || '').toLowerCase().includes(query));
    const matchesCategory = !category || record.category === category;
    let matchesStatus = status === 'all' || record.status === status;
    if (status === 'overdue') matchesStatus = isOverdue(record);
    return matchesSearch && matchesCategory && matchesStatus;
  });

  document.getElementById('borrowingsTableBody').innerHTML = rows.map((record) => {
    const overdue = isOverdue(record);
    const statusClass = overdue ? 'overdue' : record.status;
    const statusLabel = overdue ? 'Overdue' : record.status === 'borrowed' ? 'Borrowed' : 'Returned';
    return `
      <tr>
        <td class="primary-cell"><strong>${escapeHtml(record.fullName)}</strong><span>${escapeHtml(record.studentNumber || 'No student number')} · ${escapeHtml(record.section || 'No section')}</span></td>
        <td class="primary-cell"><strong>${escapeHtml(record.title)}</strong><span>${escapeHtml(record.accessionNumber)} · ${escapeHtml(record.category)}</span></td>
        <td>${escapeHtml(record.borrowedAt)}</td>
        <td>${escapeHtml(record.dueDate)}</td>
        <td><span class="badge ${statusClass}">${statusLabel}</span></td>
        <td>${record.status === 'borrowed' ? `<button class="action return mark-returned" data-id="${record.id}" type="button">Mark returned</button>` : `<span>${escapeHtml(record.returnedAt || 'Completed')}</span>`}</td>
      </tr>
    `;
  }).join('');
  document.getElementById('borrowingsEmpty').classList.toggle('hidden', rows.length > 0);
}

function renderStudents() {
  const query = document.getElementById('studentSearch').value.trim().toLowerCase();
  const rows = state.students.filter((student) => !query || [student.fullName, student.username, student.studentNumber, student.section].some((value) => String(value || '').toLowerCase().includes(query)));
  document.getElementById('studentsTableBody').innerHTML = rows.map((student) => `
    <tr>
      <td class="primary-cell"><strong>${escapeHtml(student.fullName)}</strong><span>${Number(student.activeBorrowings || 0)} active borrowing(s)</span></td>
      <td>${escapeHtml(student.username)}</td>
      <td>${escapeHtml(student.studentNumber || '—')}</td>
      <td>${escapeHtml(student.section || '—')}</td>
      <td>${Number(student.totalBorrowings || 0)}</td>
      <td><div class="actions"><button class="action edit edit-student" data-id="${student.id}" type="button">Edit</button><button class="action delete delete-student" data-id="${student.id}" type="button">Delete</button></div></td>
    </tr>
  `).join('');
  document.getElementById('studentsEmpty').classList.toggle('hidden', rows.length > 0);
}

document.getElementById('bookSearch').addEventListener('input', renderBooks);
document.getElementById('bookCategoryFilter').addEventListener('change', renderBooks);

['borrowingSearch', 'borrowingStatusFilter', 'borrowingCategoryFilter'].forEach((id) => {
  const element = document.getElementById(id);
  element.addEventListener(id === 'borrowingSearch' ? 'input' : 'change', renderBorrowings);
});
document.getElementById('studentSearch').addEventListener('input', renderStudents);

function openBookModal(book = null) {
  document.getElementById('bookForm').reset();
  document.getElementById('bookId').value = book?.id || '';
  document.getElementById('bookModalTitle').textContent = book ? 'Edit book' : 'Add book';
  document.getElementById('accessionNumber').value = book?.accessionNumber || '';
  document.getElementById('bookTitle').value = book?.title || '';
  document.getElementById('bookAuthor').value = book?.author || '';
  document.getElementById('bookCategory').value = book?.category || '';
  document.getElementById('totalCopies').value = book?.totalCopies || 1;
  document.getElementById('bookFormMessage').textContent = '';
  openModal('bookModal');
}

document.getElementById('addBookButton').addEventListener('click', () => openBookModal());
document.getElementById('booksTableBody').addEventListener('click', async (event) => {
  const editButton = event.target.closest('.edit-book');
  const deleteButton = event.target.closest('.delete-book');
  if (editButton) {
    openBookModal(state.books.find((book) => Number(book.id) === Number(editButton.dataset.id)));
  }
  if (deleteButton) {
    const book = state.books.find((item) => Number(item.id) === Number(deleteButton.dataset.id));
    if (!book || !window.confirm(`Delete “${book.title}”? Books with transaction history cannot be deleted.`)) return;
    try {
      const data = await apiFetch(`/api/books/${book.id}`, { method: 'DELETE' });
      showToast(data.message);
      await loadEverything();
    } catch (error) {
      showToast(error.message, true);
    }
  }
});

document.getElementById('bookForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = document.getElementById('bookId').value;
  const payload = {
    accessionNumber: document.getElementById('accessionNumber').value,
    title: document.getElementById('bookTitle').value,
    author: document.getElementById('bookAuthor').value,
    category: document.getElementById('bookCategory').value,
    totalCopies: Number(document.getElementById('totalCopies').value)
  };
  try {
    const data = await apiFetch(id ? `/api/books/${id}` : '/api/books', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    closeModal('bookModal');
    showToast(data.message);
    await loadEverything();
  } catch (error) {
    document.getElementById('bookFormMessage').textContent = error.message;
  }
});

function openStudentModal(student = null) {
  document.getElementById('studentForm').reset();
  document.getElementById('studentId').value = student?.id || '';
  document.getElementById('studentModalTitle').textContent = student ? 'Edit student' : 'Add student';
  document.getElementById('studentFullName').value = student?.fullName || '';
  document.getElementById('studentNumber').value = student?.studentNumber || '';
  document.getElementById('studentSection').value = student?.section || '';
  document.getElementById('studentUsername').value = student?.username || '';
  document.getElementById('studentPassword').required = !student;
  document.getElementById('passwordLabel').textContent = student ? 'New password (optional)' : 'Password';
  document.getElementById('studentFormMessage').textContent = '';
  openModal('studentModal');
}

document.getElementById('addStudentButton').addEventListener('click', () => openStudentModal());
document.getElementById('studentsTableBody').addEventListener('click', async (event) => {
  const editButton = event.target.closest('.edit-student');
  const deleteButton = event.target.closest('.delete-student');
  if (editButton) {
    openStudentModal(state.students.find((student) => Number(student.id) === Number(editButton.dataset.id)));
  }
  if (deleteButton) {
    const student = state.students.find((item) => Number(item.id) === Number(deleteButton.dataset.id));
    if (!student || !window.confirm(`Delete ${student.fullName}'s account? Accounts with transaction history cannot be deleted.`)) return;
    try {
      const data = await apiFetch(`/api/librarian/students/${student.id}`, { method: 'DELETE' });
      showToast(data.message);
      await loadEverything();
    } catch (error) {
      showToast(error.message, true);
    }
  }
});

document.getElementById('studentForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = document.getElementById('studentId').value;
  const payload = {
    fullName: document.getElementById('studentFullName').value,
    studentNumber: document.getElementById('studentNumber').value,
    section: document.getElementById('studentSection').value,
    username: document.getElementById('studentUsername').value,
    password: document.getElementById('studentPassword').value
  };
  try {
    const data = await apiFetch(id ? `/api/librarian/students/${id}` : '/api/librarian/students', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    closeModal('studentModal');
    showToast(data.message);
    await loadEverything();
  } catch (error) {
    document.getElementById('studentFormMessage').textContent = error.message;
  }
});

function openCheckoutModal() {
  const students = [...state.students].sort((a, b) => a.fullName.localeCompare(b.fullName));
  const books = state.books.filter((book) => Number(book.availableCopies) > 0).sort((a, b) => a.title.localeCompare(b.title));
  document.getElementById('checkoutStudent').innerHTML = '<option value="">Select a student</option>' + students.map((student) => `<option value="${student.id}">${escapeHtml(student.fullName)} — ${escapeHtml(student.studentNumber || student.username)}</option>`).join('');
  document.getElementById('checkoutBook').innerHTML = '<option value="">Select a book</option>' + books.map((book) => `<option value="${book.id}">${escapeHtml(book.title)} — ${book.availableCopies} available</option>`).join('');
  document.getElementById('checkoutDate').value = todayISO();
  document.getElementById('checkoutDate').max = todayISO();
  document.getElementById('checkoutFormMessage').textContent = '';
  openModal('checkoutModal');
}

document.getElementById('newCheckoutButton').addEventListener('click', openCheckoutModal);
document.getElementById('checkoutForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const data = await apiFetch('/api/librarian/borrowings', {
      method: 'POST',
      body: JSON.stringify({
        userId: Number(document.getElementById('checkoutStudent').value),
        bookId: Number(document.getElementById('checkoutBook').value),
        borrowDate: document.getElementById('checkoutDate').value
      })
    });
    closeModal('checkoutModal');
    showToast(data.message);
    await loadEverything();
    switchView('borrowings');
  } catch (error) {
    document.getElementById('checkoutFormMessage').textContent = error.message;
  }
});

document.getElementById('borrowingsTableBody').addEventListener('click', async (event) => {
  const button = event.target.closest('.mark-returned');
  if (!button || !window.confirm('Mark this book as returned?')) return;
  button.disabled = true;
  try {
    const data = await apiFetch(`/api/librarian/borrowings/${button.dataset.id}/return`, {
      method: 'POST',
      body: '{}'
    });
    showToast(data.message);
    await loadEverything();
  } catch (error) {
    showToast(error.message, true);
    button.disabled = false;
  }
});

loadEverything();
