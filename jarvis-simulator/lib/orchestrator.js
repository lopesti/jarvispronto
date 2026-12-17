
const axios = require('axios');
const { pickPersonas, generateCustomerReply } = require('./personas');
const { pickRandomProduto } = require('./produtos');

const JARVIS_URL = process.env.JARVIS_INTERNAL_URL || 'http://api:3000/internal';
const INTERNAL_TOKEN = process.env.INTERNAL_SIM_TOKEN;
const AI_PROVIDER = String(process.env.AI_PROVIDER || '').trim().toLowerCase();
const defaultJarvisTimeoutMs = AI_PROVIDER === 'ollama' ? 120000 : 20000;
const configuredJarvisTimeoutMs = Number.parseInt(process.env.JARVIS_TIMEOUT_MS || '', 10);
const jarvisTimeoutMs = Number.isInteger(configuredJarvisTimeoutMs) && configuredJarvisTimeoutMs >= 1000
    ? Math.min(configuredJarvisTimeoutMs, 300000)
    : defaultJarvisTimeoutMs;

const jarvisApi = axios.create({
    baseURL: JARVIS_URL,
    timeout: jarvisTimeoutMs,
    headers: { 'x-internal-token': INTERNAL_TOKEN },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeJid(seed) {
    const n = String(900000000 + (seed % 99999999)).padStart(9, '0');
    return `5511${n}@s.whatsapp.net`;
}

function isValidCompanyId(id) {
    return Number.isInteger(id) && (id === 2 || (id >= 4 && id <= 23));
}

class Orchestrator {
    constructor() {
        this.run = null;
    }

    getStatus() {
        if (!this.run) return { status: 'idle' };

        return {
            id: this.run.id,
            companyId: this.run.currentCompanyId,
            companyIds: this.run.companyIds,
            currentCompanyId: this.run.currentCompanyId,
            companiesTotal: this.run.companyIds.length,
            companiesCompleted: this.run.companiesCompleted,
            currentCompanyIndex: this.run.currentCompanyIndex,
            status: this.run.status,
            startedAt: this.run.startedAt,
            conversations: Array.from(this.run.conversations.values()),
        };
    }

    stop() {
        if (this.run && this.run.status === 'running') {
            this.run.status = 'stopping';
        }
    }

    async start(io, {
        quantity,
        personaIds,
        pacingMs,
        maxTurns,
        companyIds,
        companyPauseMs = 5000,
    }) {
        if (this.run && ['running', 'stopping'].includes(this.run.status)) {
            throw new Error('Já existe uma simulação em andamento.');
        }

        if (!INTERNAL_TOKEN) {
            throw new Error('INTERNAL_SIM_TOKEN não configurado.');
        }

        if (!Array.isArray(companyIds) || companyIds.length === 0) {
            throw new Error('Nenhuma empresa selecionada.');
        }

        const ids = [...new Set(companyIds.map(Number))];

        if (ids.some((id) => !isValidCompanyId(id))) {
            throw new Error('Lista de empresas inválida.');
        }

        const personas = pickPersonas(personaIds);

        if (!personas || personas.length === 0) {
            throw new Error('Nenhuma persona disponível.');
        }

        const runId = 'run_' + Date.now();

        this.run = {
            id: runId,
            companyId: ids[0],
            currentCompanyId: ids[0],
            companyIds: ids,
            currentCompanyIndex: 0,
            companiesCompleted: 0,
            status: 'running',
            startedAt: new Date().toISOString(),
            conversations: new Map(),
        };

        io.emit('run:started', this.getStatus());

        this.executeRun(io, runId, {
            quantity,
            personas,
            pacingMs,
            maxTurns,
            companyPauseMs,
        }).catch((err) => {
            if (this.run && this.run.id === runId) {
                this.run.status = 'error';
                io.emit('run:finished', this.getStatus());
            }
            console.error('[simulator] Erro na fila:', err.message);
        });

        return this.getStatus();
    }

    async executeRun(io, runId, options) {
        const {
            quantity,
            personas,
            pacingMs,
            maxTurns,
            companyPauseMs,
        } = options;

        let globalIndex = 0;

        for (let companyIndex = 0;
            companyIndex < this.run.companyIds.length;
            companyIndex += 1) {

            if (!this.run || this.run.id !== runId || this.run.status === 'stopping') {
                break;
            }

            const companyId = this.run.companyIds[companyIndex];

            this.run.currentCompanyId = companyId;
            this.run.currentCompanyIndex = companyIndex + 1;
            this.run.companyId = companyId;

            io.emit('run:progress', this.getStatus());

            console.log(`[simulator] Empresa ${companyId}: iniciando`);

            // Uma conversa por vez, sem concorrência entre tenants.
            for (let i = 0; i < quantity; i += 1) {
                if (!this.run || this.run.id !== runId || this.run.status === 'stopping') {
                    break;
                }

                const persona = personas[globalIndex % personas.length];

                await this.runConversation(
                    io,
                    runId,
                    companyId,
                    globalIndex,
                    persona,
                    { pacingMs, maxTurns }
                );

                globalIndex += 1;

                if (i < quantity - 1 &&
                    this.run &&
                    this.run.status === 'running') {
                    await sleep(pacingMs);
                }
            }

            if (this.run.status === 'stopping') {
                break;
            }

            this.run.companiesCompleted += 1;
            io.emit('run:progress', this.getStatus());

            console.log(`[simulator] Empresa ${companyId}: concluída`);

            if (companyIndex < this.run.companyIds.length - 1) {
                await sleep(companyPauseMs);
            }
        }

        if (this.run && this.run.id === runId) {
            this.run.status =
                this.run.status === 'stopping' ? 'stopped' : 'done';

            io.emit('run:finished', this.getStatus());
        }
    }

    async runConversation(io, runId, companyId, index, persona, {
        pacingMs,
        maxTurns,
    }) {
        const jid = fakeJid(Date.now() + index * 7919);

        const convo = {
            jid,
            companyId,
            persona: persona.label,
            produto: null,
            productId: null,
            turns: 0,
            status: 'iniciando',
            log: [],
        };

        this.run.conversations.set(jid, convo);
        io.emit('conversation:update', { runId, jid, convo });

        const atualizar = () => {
            io.emit('conversation:update', { runId, jid, convo });
        };

        let produto;

        try {
            produto = await pickRandomProduto(companyId);

            if (!produto || !produto.id) {
                throw new Error('Produto sem identificador válido.');
            }

            convo.produto = produto.nome || produto.name || 'Produto';
            convo.productId = Number(produto.id);

            if (!Number.isInteger(convo.productId) || convo.productId <= 0) {
                throw new Error('Identificador do produto inválido.');
            }
        } catch (err) {
            convo.status = 'erro-produto: ' + err.message;
            atualizar();
            return;
        }

        try {
            await jarvisApi.post('/simulate/reset', {
                phone: jid,
                companyId,
            });
        } catch (err) {
            convo.status = 'erro-reset: ' +
                (err.response?.data?.error || err.message);
            atualizar();
            return;
        }

        const history = [];

        for (let turn = 0; turn < maxTurns; turn += 1) {
            if (!this.run ||
                this.run.id !== runId ||
                this.run.status === 'stopping') {
                convo.status = 'parado';
                atualizar();
                break;
            }

            let customerText;

            try {
                customerText = await generateCustomerReply(
                    persona,
                    history,
                    produto
                );
            } catch (err) {
                convo.status = 'erro-persona: ' + err.message;
                atualizar();
                break;
            }

            let jarvisText;

            try {
                const { data } = await jarvisApi.post('/simulate', {
                    from: jid,
                    text: customerText,
                    companyId,
                    productId: convo.productId,
                });

                jarvisText = data.response;
            } catch (err) {
                convo.status = 'erro-jarvis: ' +
                    (err.response?.data?.error || err.message);
                atualizar();
                break;
            }

            convo.turns = turn + 1;
            convo.status = 'em andamento';

            convo.log.push({
                from: 'cliente',
                text: customerText,
                at: new Date().toISOString(),
            });

            convo.log.push({
                from: 'jarvis',
                text: jarvisText,
                at: new Date().toISOString(),
            });

            atualizar();

            history.push({ role: 'user', content: customerText });

            if (jarvisText) {
                history.push({ role: 'assistant', content: jarvisText });
            }

            if (turn < maxTurns - 1) {
                await sleep(pacingMs);
            }
        }

        if (convo.status === 'em andamento') {
            convo.status = 'concluída';
        }

        atualizar();
    }
}

module.exports = new Orchestrator();
