import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_PATH = path.resolve(__dirname, '..', 'python', 'ai_engine.py');
const RAG_ENGINE_PATH = path.resolve(__dirname, '..', 'python', 'rag_engine.py');

function resolvePythonBin() {
  return process.env.PYTHON_BIN || 'python';
}

function spawnPythonScript(scriptPath, payload, signal) {
  const child = spawn(resolvePythonBin(), ['-u', scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1'
    }
  });

  if (signal) {
    if (signal.aborted) {
      child.kill();
    } else {
      signal.addEventListener('abort', () => child.kill(), { once: true });
    }
  }

  child.stdin.end(JSON.stringify(payload), 'utf8');
  return child;
}

function runPythonJson(scriptPath, payload, signal) {
  const child = spawnPythonScript(scriptPath, payload, signal);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          resolve({ code, parsed: JSON.parse(trimmed), stderr });
          return;
        } catch {
          const lastLine = trimmed.split(/\r?\n/).pop();
          try {
            resolve({ code, parsed: JSON.parse(lastLine), stderr });
            return;
          } catch {
            // fall through
          }
        }
      }
      reject(new Error(stderr.trim() || `Python process exited with code ${code}.`));
    });
  });
}

export async function* streamViaPython({ config, messages, signal }) {
  const child = spawnPythonScript(ENGINE_PATH, { action: 'stream', config, messages }, signal);

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });

  let buffer = '';
  let sawDone = false;
  child.stdout.setEncoding('utf8');

  for await (const chunk of child.stdout) {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === 'chunk' && typeof event.text === 'string') {
        yield event.text;
      } else if (event.type === 'error') {
        throw new Error(event.error || 'Python AI engine failed.');
      } else if (event.type === 'done') {
        sawDone = true;
      }
    }
  }

  if (buffer.trim()) {
    try {
      const event = JSON.parse(buffer.trim());
      if (event.type === 'chunk' && typeof event.text === 'string') {
        yield event.text;
      } else if (event.type === 'error') {
        throw new Error(event.error || 'Python AI engine failed.');
      } else if (event.type === 'done') {
        sawDone = true;
      }
    } catch (err) {
      if (err instanceof Error && err.name !== 'SyntaxError') throw err;
    }
  }

  const exitCode = await exitPromise;
  if (!sawDone && !signal?.aborted && exitCode !== 0) {
    throw new Error(stderr.trim() || `Python AI engine exited with code ${exitCode}.`);
  }
}

export async function fetchModelsViaPython(config) {
  const { parsed } = await runPythonJson(ENGINE_PATH, { action: 'models', config });
  if (parsed.type === 'models' && parsed.result) {
    return parsed.result;
  }
  if (parsed.type === 'error') {
    throw new Error(parsed.error || 'Failed to fetch models.');
  }
  throw new Error('Unexpected Python model response.');
}

export async function extractPdfViaPython(pdfBase64) {
  const { parsed } = await runPythonJson(RAG_ENGINE_PATH, { action: 'extract', pdfBase64 });
  if (parsed.ok && parsed.result) {
    return parsed.result;
  }
  throw new Error(parsed.error || 'Failed to extract text from PDF.');
}

export async function retrievePdfChunksViaPython(query, chunks, topK = 6) {
  const { parsed } = await runPythonJson(RAG_ENGINE_PATH, {
    action: 'retrieve',
    query,
    chunks,
    topK
  });
  if (parsed.ok && Array.isArray(parsed.chunks)) {
    return parsed.chunks;
  }
  throw new Error(parsed.error || 'Failed to retrieve PDF excerpts.');
}
