#!/usr/bin/env node

/**
 * Kapture MCP Server — Entry Point
 *
 * Responsabilità:
 *  - Bootstrap di tutti i componenti core (TabRegistry, WebSocket, HTTP)
 *  - Routing HTTP e WebSocket
 *  - Graceful shutdown su SIGINT
 */

import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

import { TabRegistry }              from './tab-registry.js';
import { BrowserWebSocketManager }  from './browser-websocket-manager.js';
import { BrowserCommandHandler }    from './browser-command-handler.js';
import { MCPServerManager }         from './mcp-server-manager.js';
import { logger }                   from './logger.js';
import { ResourceHandler }          from './resource-handler.js';
import { ToolHandler }              from './tool-handler.js';
import { checkIfPortInUse }         from './port-check.js';
import { detectAssistants, configureAssistants } from './assistant-manager.js';

process.title = 'Kapture MCP Server';
const PORT = 61822;
const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const tabRegistry         = new TabRegistry();
const wss                 = new WebSocketServer({ noServer: true });
const browserWebSocketMgr = new BrowserWebSocketManager(wss, tabRegistry);
const commandHandler      = new BrowserCommandHandler(browserWebSocketMgr, tabRegistry);

browserWebSocketMgr.setResponseHandler((response) => {
    commandHandler.handleCommandResponse(response);
});

const toolHandler     = new ToolHandler(commandHandler, tabRegistry);
const resourceHandler = new ResourceHandler(tabRegistry, toolHandler);

const mcpServerManager = new MCPServerManager(
    browserWebSocketMgr, tabRegistry, commandHandler, resourceHandler, toolHandler
);

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJSON(res, statusCode, payload) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
}

function sendError(res, statusCode, message) {
    sendJSON(res, statusCode, { error: message });
}

async function serveStaticHtml(res, filePath) {
    try {
        const content = await readFile(filePath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
    } catch (err) {
        logger.error('Errore serving file statico:', err);
        sendError(res, 404, 'File non trovato: ' + filePath);
    }
}

async function handleResourceRequest(req, res) {
    let kaptureUri = req.url.substring(1);
    const isScreenshotView = kaptureUri.includes('/screenshot/view');
    if (kaptureUri === 'tabs') {
        kaptureUri = 'kapture://tabs';
    } else if (kaptureUri.startsWith('tab/')) {
        kaptureUri = 'kapture://' + kaptureUri.replace('/screenshot/view', '/screenshot');
    } else {
        return sendError(res, 404, 'Endpoint non trovato');
    }
    try {
        const { isError, contents } = await resourceHandler.readResource(kaptureUri);
        if (!isError && isScreenshotView) {
            const c = contents[1];
            res.writeHead(200, { 'Content-Type': c.mimeType });
            res.end(Buffer.from(c.blob, 'base64'));
            return;
        }
        let result = contents[0].text;
        if (!isError && kaptureUri.includes('/screenshot')) {
            const obj = JSON.parse(contents[0].text);
            result = JSON.stringify({ ...obj, mimeType: contents[1].mimeType, data: contents[1].blob });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(result);
    } catch (err) {
        logger.error('Errore risorsa Kapture:', err);
        sendError(res, err.message?.includes('not found') ? 404 : 500, err.message);
    }
}

function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', c => { body += c.toString(); });
        req.on('end',  () => resolve(body));
        req.on('error', reject);
    });
}

const httpServer = createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
    const { url, method } = req;
    if (url === '/' && method === 'GET') return sendJSON(res, 200, mcpServerManager.getConnectionInfo());
    if (url?.startsWith('/test.html') && method === 'GET') return serveStaticHtml(res, join(__dirname, '..', 'test.html'));
    if (url === '/welcome' && method === 'GET') return serveStaticHtml(res, join(__dirname, '..', 'static', 'welcome.html'));
    if (url === '/assistants' && method === 'GET') {
        try { return sendJSON(res, 200, detectAssistants()); }
        catch (err) { logger.error('Errore assistenti:', err); return sendError(res, 500, 'Rilevamento fallito'); }
    }
    if (url === '/assistants/configure' && method === 'POST') {
        try {
            const body = await readRequestBody(req);
            return sendJSON(res, 200, configureAssistants(JSON.parse(body)));
        } catch (err) {
            logger.error('Errore configurazione:', err);
            return sendError(res, err instanceof SyntaxError ? 400 : 500, err.message ?? 'Errore');
        }
    }
    if (method === 'GET') return handleResourceRequest(req, res);
    return sendError(res, 404, 'Endpoint non trovato');
});

httpServer.on('error', (err) => { logger.error('Errore HTTP server:', err); process.exit(1); });

httpServer.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
});

wss.on('connection', (ws, request) => {
    if ((request.url ?? '') === '/mcp') {
        mcpServerManager.connectWebSocket(ws).catch((err) => { logger.error('WS MCP error:', err); ws.close(); });
    }
});

async function startServer() {
    await checkIfPortInUse(PORT);
    httpServer.listen(PORT, () => {
        const s = '='.repeat(70);
        console.log(s);
        console.log('  Kapture MCP Server — Avviato su porta ' + PORT);
        console.log(s);
    });
}

process.on('SIGINT', () => {
    logger.log('SIGINT — shutdown in corso...');
    commandHandler.cleanup();
    browserWebSocketMgr.shutdown();
    httpServer.close(() => { logger.log('Shutdown completato.'); process.exit(0); });
    setTimeout(() => { logger.error('Timeout shutdown.'); process.exit(1); }, 5000);
});

startServer();
