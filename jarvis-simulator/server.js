
require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const orchestrator = require('./lib/orchestrator');
const { getPersonaPool } = require('./lib/personas');
const aiPool = require('./lib/aiPool');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/personas', (_req, res) => {
    res.json(getPersonaPool());
});

app.get('/api/status', (_req, res) => {
    res.json({ ...orchestrator.getStatus(), aiPoolSize: aiPool.poolSize() });
});

app.post('/api/run', async (req, res) => {
    const {
        companyId,
        quantity = 5,
        personaIds = [],
        pacingMs = 1500,
        maxTurns = 6,
    } = req.body || {};

    const allCompanies = String(companyId).toLowerCase() === 'all';

    const companyIds = allCompanies
        ? Array.from({ length: 20 }, (_, i) => i + 4)
        : [Number(companyId)];

    const isValidCompanyId = (id) =>
        Number.isInteger(id) && (id === 2 || (id >= 4 && id <= 23));

    if (companyIds.some((id) => !isValidCompanyId(id))) {
        return res.status(400).json({
            error: 'Selecione uma empresa válida.'
        });
    }

    // Lote completo limitado a 5 conversas por empresa.
    const qty = Math.min(
        Math.max(parseInt(quantity, 10) || 1, 1),
        allCompanies ? 5 : 200
    );

    const turns = Math.min(Math.max(parseInt(maxTurns, 10) || 1, 1), 20);

    // Intervalo mínimo mais conservador no lote completo.
    const pacing = Math.min(
        Math.max(parseInt(pacingMs, 10) || 1500, allCompanies ? 1500 : 300),
        15000
    );

    try {
        const status = await orchestrator.start(io, {
            companyIds,
            quantity: qty,
            personaIds,
            pacingMs: pacing,
            maxTurns: turns,
            companyPauseMs: 5000,
        });

        res.json(status);
    } catch (err) {
        res.status(409).json({ error: err.message });
    }
});

app.post('/api/stop', (_req, res) => {
    orchestrator.stop();
    res.json({ ok: true });
});

io.on('connection', (socket) => {
    socket.emit('run:status', orchestrator.getStatus());
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
    console.log(`[jarvis-simulator] rodando em http://0.0.0.0:${PORT}`);
    console.log(`[jarvis-simulator] falando com Jarvis em ${process.env.JARVIS_INTERNAL_URL}`);
});
