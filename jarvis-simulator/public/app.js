const socket = io();

const tbody = document.getElementById('tbody');
const statusEl = document.getElementById('status');
const personaListEl = document.getElementById('personaList');
const rows = new Map();

function badgeClass(status) {
  if (status.startsWith('erro')) return 'b-err';
  if (status === 'concluída') return 'b-done';
  if (status === 'parado') return 'b-stop';
  return 'b-run';
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function renderRow(jid, convo) {
  let tr = rows.get(jid);

  if (!tr) {
    tr = document.createElement('tr');
    rows.set(jid, tr);
    tbody.prepend(tr);
  }

  const lastTwo = (convo.log || []).slice(-2);

  const logHtml = lastTwo
    .map((l) =>
      `<div class="${l.from}">
        <b>${l.from === 'cliente' ? 'Cliente' : 'Jarvis'}:</b>
        ${escapeHtml(l.text || '')}
      </div>`
    )
    .join('');

  tr.innerHTML = `
    <td>${escapeHtml(convo.persona)}</td>
    <td>${escapeHtml(convo.produto || '—')}</td>
    <td>${escapeHtml(jid.split('@')[0])}</td>
    <td><span class="badge ${badgeClass(convo.status)}">${escapeHtml(convo.status)}</span></td>
    <td>${Number(convo.turns) || 0}</td>
    <td><div class="log">${logHtml}</div></td>
  `;
}

function applyStatus(status) {
  const startBtn = document.getElementById('startBtn');
  startBtn.disabled = !!status &&
    ['running', 'stopping'].includes(status.status);

  if (!status || status.status === 'idle') {
    statusEl.textContent = 'Ocioso';
    return;
  }

  const lote = status.companiesTotal > 1
    ? ` | Empresa ${status.currentCompanyIndex}/${status.companiesTotal} (${status.currentCompanyId}) | Concluídas: ${status.companiesCompleted}`
    : ` | Empresa ${status.currentCompanyId || status.companyId}`;

  statusEl.textContent =
    `Execução ${status.id} | ${status.status}${lote}`;

  (status.conversations || []).forEach((c) => renderRow(c.jid, c));
}

socket.on('run:status', applyStatus);
socket.on('run:started', applyStatus);
socket.on('run:progress', applyStatus);
socket.on('run:finished', applyStatus);

socket.on('conversation:update', ({ jid, convo }) => {
  renderRow(jid, convo);
});

async function loadPersonas() {
  try {
    const res = await fetch('/api/personas');
    if (!res.ok) throw new Error('Falha ao carregar personas.');

    const personas = await res.json();

    personaListEl.innerHTML = personas
      .map((p) =>
        `<label class="checkbox">
          <input type="checkbox" value="${escapeHtml(p.id)}" />
          ${escapeHtml(p.label)}
        </label>`
      )
      .join('');
  } catch (err) {
    personaListEl.textContent = err.message;
  }
}

loadPersonas();

document.getElementById('startBtn').addEventListener('click', async () => {
  const companyId = document.getElementById('companyId').value;

  if (!companyId) {
    alert('Selecione uma empresa ou Todas as empresas.');
    return;
  }

  const quantity = document.getElementById('quantity').value;
  const maxTurns = document.getElementById('maxTurns').value;
  const pacingMs = document.getElementById('pacingMs').value;

  const personaIds = Array.from(
    personaListEl.querySelectorAll('input:checked')
  ).map((input) => input.value);

  rows.clear();
  tbody.innerHTML = '';

  const startBtn = document.getElementById('startBtn');
  startBtn.disabled = true;

  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyId,
        quantity,
        maxTurns,
        pacingMs,
        personaIds,
      }),
    });

    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || 'Erro ao iniciar simulação.');
    }

    applyStatus(data);
  } catch (err) {
    startBtn.disabled = false;
    alert(err.message);
  }
});

document.getElementById('stopBtn').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/stop', { method: 'POST' });

    if (!res.ok) {
      throw new Error('Não foi possível solicitar a parada.');
    }
  } catch (err) {
    alert(err.message);
  }
});
