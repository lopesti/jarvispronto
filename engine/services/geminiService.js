
const { GoogleGenerativeAI } = require('@google/generative-ai');
const Groq = require('groq-sdk');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');
const cache = require('./cacheService');
const db = require('../models/database');

const botConfigPath = path.join(__dirname, '../../bot_volumetrao.json');

let botConfig;

if (fs.existsSync(botConfigPath)) {
  botConfig = JSON.parse(fs.readFileSync(botConfigPath, 'utf8'));
} else if (process.env.ALLOW_DEFAULT_BOT_CONFIG === '1') {
  logger.warn('[gemini] Configuração padrão ativada: arquivo do bot ausente.');

  botConfig = {
    systemPrompt: 'Você é um assistente virtual prestativo. Responda com clareza e objetividade.',
    fallbackMessage: 'Desculpe, estou com dificuldades técnicas. Tente novamente mais tarde.',
  };
} else {
  throw new Error(
    'Arquivo bot_volumetrao.json ausente. Configure o arquivo ou autorize explicitamente a configuração padrão.'
  );
}

if (
  !botConfig ||
  typeof botConfig.systemPrompt !== 'string' ||
  typeof botConfig.fallbackMessage !== 'string'
) {
  throw new Error('Configuração do bot inválida: systemPrompt e fallbackMessage são obrigatórios.');
}

const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;

const groq = process.env.GROQ_API_KEY
  ? new Groq({ apiKey: process.env.GROQ_API_KEY })
  : null;
const ollamaBaseUrl = String(process.env.OLLAMA_BASE_URL || '').trim().replace(/\/+$/, '');
const ollamaModel = process.env.OLLAMA_MODEL || 'qwen2.5:7b';
const preferredAIProvider = String(process.env.AI_PROVIDER || '').trim().toLowerCase();

// ═══════════════════════════════════════════════════════════════════════════
// Cache key com tenant (BUG-008 corrigido)
// F-02: NAO cacheia mensagens curtas/ambiguas
// ═══════════════════════════════════════════════════════════════════════════

function normalizeInput(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[?!.,;]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCacheKey(userInput, companyId) {
  const cid = Number(companyId) || 0;
  const inputHash = crypto
    .createHash('sha256')
    .update(normalizeInput(userInput))
    .digest('hex')
    .slice(0, 16);

  return `ia:${cid}:${inputHash}`;
}

function isAmbiguousShortInput(userInput) {
  const t = normalizeInput(userInput);

  if (!t) return true;
  if (t.length < 25) return true;

  return /^(sim|nao|ok|pode|quanto|qual|como|quando|onde|esse|essa|isso|beleza|blz|vlw|obg|obrigado|valeu)\b/.test(t);
}

// ═══════════════════════════════════════════════════════════════════════════
// Prompt por tenant (BUG-009) + catalogo de produtos (F-03)
// ═══════════════════════════════════════════════════════════════════════════

const _promptCache = new Map();
const PROMPT_TTL_MS = 60 * 1000;

/**
 * F-03: busca os produtos do tenant e monta o bloco de contexto.
 * Retorna string vazia se nao houver produtos.
 */
async function buildProductsContext(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT nome, descricao, preco, estoque
         FROM produtos
        WHERE company_id = $1
          AND (estoque IS NULL OR estoque > 0)
        ORDER BY id
        LIMIT 50`,
      [companyId]
    );

    if (!rows.length) return '';

    const linhas = rows.map((p) => {
      const nome = p.nome || '(sem nome)';

      const preco =
        p.preco !== null && p.preco !== undefined
          ? `R$ ${Number(p.preco).toFixed(2)}`
          : 'preco sob consulta';

      const estoque =
        p.estoque !== null && p.estoque !== undefined
          ? ` | estoque: ${p.estoque}`
          : '';

      const desc = p.descricao
        ? ` | ${String(p.descricao).slice(0, 120)}`
        : '';

      return `- ${nome}: ${preco}${estoque}${desc}`;
    });

    return (
      '\n\n=== CATALOGO DE PRODUTOS DO TENANT ===\n' +
      linhas.join('\n') +
      '\n\nREGRAS SOBRE O CATALOGO:\n' +
      '- Use APENAS os produtos acima para responder sobre precos, disponibilidade e caracteristicas.\n' +
      '- NUNCA invente produtos, precos ou promocoes que nao estao na lista.\n' +
      '- Se o cliente pedir algo fora do catalogo, diga honestamente que nao trabalhamos com esse item.\n' +
      '- Se o preco estiver como "sob consulta", ofereca falar com um atendente.'
    );
  } catch (err) {
    logger.warn(`[gemini] buildProductsContext(${companyId}) falhou: ${err.message}`);
    return '';
  }
}

/**
 * Contexto exclusivo do produto selecionado para uma conversa simulada.
 * A consulta também garante o isolamento por empresa (tenant).
 */
async function buildSelectedProductContext(productId, companyId) {
  const { rows } = await db.query(
    `SELECT nome, descricao, preco, estoque
       FROM produtos
      WHERE id = $1
        AND company_id = $2
      LIMIT 1`,
    [productId, companyId]
  );

  if (!rows.length) {
    throw new Error('Produto selecionado não pertence à empresa');
  }

  const produto = rows[0];

  const preco =
    produto.preco !== null && produto.preco !== undefined
      ? `R$ ${Number(produto.preco).toFixed(2)}`
      : 'Sob consulta';

  const estoque =
    produto.estoque !== null && produto.estoque !== undefined
      ? String(produto.estoque)
      : 'Não informado';

  return (
    '\n\n=== PRODUTO DESTA CONVERSA ===\n' +
    `Nome: ${produto.nome || 'Não informado'}\n` +
    `Preço: ${preco}\n` +
    `Estoque: ${estoque}\n` +
    `Descrição: ${produto.descricao || 'Não informada'}\n\n` +
    'REGRAS PARA ESTA CONVERSA:\n' +
    '- Priorize este produto ao responder às perguntas do cliente.\n' +
    '- Considere que o cliente está interessado neste produto específico.\n' +
    '- Utilize os dados cadastrados para informar preço, estoque e características.\n' +
    '- Não invente características, descontos, preços ou disponibilidade.\n' +
    '- Se não souber alguma informação, informe que precisa confirmar com um atendente.\n' +
    '- Não confunda este produto com outros itens do catálogo da empresa.\n'
  );
}

async function getSystemPrompt(companyId) {
  const cid = Number(companyId);

  const fallback = {
    systemPrompt: botConfig.systemPrompt,
    fallbackMessage: botConfig.fallbackMessage,
  };

  if (!cid || Number.isNaN(cid)) return fallback;

  const now = Date.now();
  const hit = _promptCache.get(cid);

  if (hit && hit.expiresAt > now) return hit;

  try {
    const { rows } = await db.query(
      `SELECT config->>'systemPrompt'    AS system_prompt,
              config->>'fallbackMessage' AS fallback_message
         FROM companies
        WHERE id = $1`,
      [cid]
    );

    const row = (rows && rows[0]) || {};

    const basePrompt =
      row.system_prompt && String(row.system_prompt).trim()
        ? row.system_prompt
        : botConfig.systemPrompt;

    const fallbackMessage =
      row.fallback_message && String(row.fallback_message).trim()
        ? row.fallback_message
        : botConfig.fallbackMessage;

    // F-03: injeta catalogo de produtos no prompt do sistema
    const productsContext = await buildProductsContext(cid);

    const result = {
      systemPrompt: basePrompt + productsContext,
      fallbackMessage,
      expiresAt: now + PROMPT_TTL_MS,
    };

    _promptCache.set(cid, result);
    return result;
  } catch (err) {
    logger.warn(`[gemini] getSystemPrompt(${cid}) falhou: ${err.message}`);
    return fallback;
  }
}

function invalidateSystemPromptCache(companyId) {
  if (companyId === undefined || companyId === null) {
    _promptCache.clear();
    return;
  }

  _promptCache.delete(Number(companyId));
}

// ═══════════════════════════════════════════════════════════════════════════
// Geracao com cache isolado por tenant e produto
// F-02: skip cache p/ msg curta
// SIMULADOR: skip cache quando existe productId
// ═══════════════════════════════════════════════════════════════════════════

async function generateResponse(
  userInput,
  history = [],
  companyId,
  productId = null
) {
  const cid = Number(companyId);

  if (!cid || Number.isNaN(cid)) {
    logger.warn('[gemini] companyId ausente — gerando sem cache');
    return await generateWithoutCache(userInput, history);
  }

  const { systemPrompt, fallbackMessage } = await getSystemPrompt(cid);

  let effectiveSystemPrompt = systemPrompt;

  if (productId !== null && productId !== undefined) {
    const pid = Number(productId);

    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('productId inválido');
    }

    const selectedProductContext = await buildSelectedProductContext(pid, cid);
    effectiveSystemPrompt += selectedProductContext;

    logger.info(
      `[gemini] Contexto de produto ativo company=${cid} product=${pid}`
    );
  }

  const cacheKey = buildCacheKey(userInput, cid);

  // Evita reutilizar respostas de outro produto na mesma empresa.
  const skipCache =
    Boolean(productId) || isAmbiguousShortInput(userInput);

  if (!skipCache) {
    const cached = await cache.get(cacheKey);

    if (cached) {
      logger.info(
        `[gemini] Cache HIT company=${cid} input="${String(userInput).slice(0, 40)}"`
      );

      return cached;
    }
  } else {
    logger.info(
      `[gemini] Cache SKIP company=${cid} product=${productId || 'nenhum'} input="${String(userInput).slice(0, 40)}"`
    );
  }

  if (preferredAIProvider === 'ollama') {
    try {
      const response = await generateWithOllama(userInput, history, effectiveSystemPrompt);
      if (!skipCache) await cache.set(cacheKey, response, 3600);
      logger.info(`[gemini] Resposta gerada pelo Ollama company=${cid}`);
      return response;
    } catch (error) {
      logger.warn(`[gemini] Ollama falhou (${error.message}), usando provedores configurados...`);
    }
  }

  try {
    if (groq) {
      logger.info(`[gemini] Groq company=${cid}...`);

      const response = await generateWithGroq(
        userInput,
        history,
        effectiveSystemPrompt
      );

      if (!skipCache) {
        await cache.set(cacheKey, response, 3600);
      }

      logger.info(`[gemini] Resposta gerada pelo Groq company=${cid}`);

      return response;
    }

    throw new Error('Groq nao configurado');
  } catch (error) {
    logger.warn(`[gemini] Groq falhou (${error.message}), usando Gemini...`);
  }

  try {
    if (!genAI) throw new Error('Gemini nao configurado');

    const response = await generateWithGemini(
      userInput,
      history,
      effectiveSystemPrompt
    );

    if (!skipCache) {
      await cache.set(cacheKey, response, 3600);
    }

    logger.info(`[gemini] Resposta gerada pelo Gemini company=${cid}`);

    return response;
  } catch (err) {
    logger.error(`[gemini] Ambas IAs falharam: ${err.message}`);

    const fb =
      fallbackMessage ||
      'Desculpe, estou com problemas tecnicos. Tente novamente mais tarde.';

    if (!skipCache) {
      await cache.set(cacheKey, fb, 60);
      logger.info(`[gemini] Fallback cacheado company=${cid} TTL=60s`);
    }

    return fb;
  }
}

async function generateWithoutCache(userInput, history) {
  if (preferredAIProvider === 'ollama') {
    try {
      return await generateWithOllama(userInput, history, botConfig.systemPrompt);
    } catch (error) {
      logger.warn('[gemini] Ollama falhou: ' + error.message);
    }
  }

  try {
    if (groq) {
      return await generateWithGroq(
        userInput,
        history,
        botConfig.systemPrompt
      );
    }

    throw new Error('Groq nao configurado');
  } catch (error) {
    logger.warn('[gemini] Groq falhou: ' + error.message);
  }

  try {
    if (!genAI) throw new Error('Gemini nao configurado');

    return await generateWithGemini(
      userInput,
      history,
      botConfig.systemPrompt
    );
  } catch (err) {
    logger.error('[gemini] Ambas IAs falharam: ' + err.message);

    return (
      botConfig.fallbackMessage ||
      'Desculpe, estou com problemas tecnicos. Tente novamente mais tarde.'
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Providers
// ═══════════════════════════════════════════════════════════════════════════

async function generateWithOllama(userInput, history, systemPrompt) {
  if (!ollamaBaseUrl) throw new Error('OLLAMA_BASE_URL nao configurada');

  const endpoint = `${ollamaBaseUrl.endsWith('/v1') ? ollamaBaseUrl : `${ollamaBaseUrl}/v1`}/chat/completions`;
  const messages = [
    { role: 'system', content: systemPrompt || botConfig.systemPrompt },
    ...history.map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: userInput },
  ];
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ollamaModel,
      messages,
      temperature: 0.4,
      max_tokens: 500,
      stream: false,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(data.error || data).slice(0, 300)}`);
  }
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Ollama retornou resposta vazia');
  return text;
}

async function generateWithGroq(userInput, history, systemPrompt) {
  const messages = [
    { role: 'system', content: systemPrompt || botConfig.systemPrompt },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: userInput },
  ];

  const response = await groq.chat.completions.create({
    model: 'openai/gpt-oss-120b',
    messages,
    max_tokens: 500,
    temperature: 0.4,
  });

  return response.choices[0].message.content;
}

async function generateWithGemini(userInput, history, systemPrompt) {
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.0-flash',
    systemInstruction: systemPrompt || botConfig.systemPrompt,
  });

  const chat = model.startChat({
    history: history.map((h) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content }],
    })),
  });

  const result = await chat.sendMessage('Usuario: ' + userInput);

  return result.response.text();
}

module.exports = {
  generateResponse,
  buildCacheKey,
  normalizeInput,
  getSystemPrompt,
  invalidateSystemPromptCache,
};
