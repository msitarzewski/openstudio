/**
 * The one client for language models: any server with the OpenAI chat API, such
 * as Ollama, LM Studio, llama.cpp or vLLM, on this computer or elsewhere.
 *
 *   LLM_BASE_URL   where it is, with /v1. Without it, LM Studio and then Ollama
 *                  are looked for on this computer.
 *   LLM_MODEL      which model. Without it, an installed chat model is chosen:
 *                  one that is already loaded, else the newest that fits.
 *   LLM_API_KEY    only for servers that want one
 *
 * Models are asked not to think aloud first, because people are waiting. What
 * one thinks anyway is never passed on.
 *
 * Whatever goes wrong becomes a MindError with a message to show as it is.
 */

import os from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';

/** The language model gave nothing useful. The message can be shown to a person. */
export class MindError extends Error {
  /** @param {string} message
   *  @param {{ stopped?: boolean }} [options] - stopped: the caller itself ended it */
  constructor(message, { stopped = false } = {}) {
    super(message);
    this.stopped = stopped;
  }
}

const PLACES = ['http://127.0.0.1:1234/v1', 'http://127.0.0.1:11434/v1']; // LM Studio, Ollama
const LOOK_MS = 3000;
const TRUST_MS = 30_000;       // how long an answer to "is it there?" stays true
const TRUST_FAILURE_MS = 3000;
const ANSWER_MS = 60_000;
const NOT_YET_TRIES = 5;       // a 503 says "not now": llama.cpp while it loads a model, Lucid while a helper connects
const NOT_YET_MS = 2000;
const MEMORY_SHARE = 0.6;      // a larger model would leave no room for the show
const NOT_FOR_CHAT = /embed|rerank|whisper|phonon|tts|speech|audio|ocr|guard|moderation|diffusion|image|bge-|minilm/i;
const FOR_CODE = /cod(e|er|ing)\b/i;

const NOBODY = 'No language model can be reached. Start LM Studio or Ollama on this station, or check LLM_BASE_URL in its settings.';
const WANTS_KEY = 'The language model wants a key. Set LLM_API_KEY in the settings of this station.';
const NO_MODEL = 'No language model is installed on this station. Install one in LM Studio or Ollama.';
const TOO_LONG = 'The language model took too long. Try again, or use a smaller model.';
const UNUSABLE = 'The language model gave no usable answer. Try again.';
const notInstalled = (model) => `The language model "${model}" is not installed. Check LLM_MODEL in the settings of this station.`;

/**
 * Leaves out what a model thinks aloud, also when a tag is split over two pieces.
 * Some models never write the opening tag: `inside` says that this is one of them.
 */
class ThoughtFilter {
  constructor(inside) {
    this.inside = inside;
    this.unopened = false; // a closing tag came without an opening one
    this.rest = '';
  }

  feed(text) {
    this.rest += text;
    let said = '';
    for (;;) {
      const tag = /<(\/?)think(?:ing)?>/i.exec(this.rest);
      if (!tag) break;
      if (!this.inside) {
        if (tag[1]) this.unopened = true;
        else said += this.rest.slice(0, tag.index);
      }
      this.inside = !tag[1];
      this.rest = this.rest.slice(tag.index + tag[0].length);
    }
    const start = this.rest.lastIndexOf('<');
    const keep = start >= 0 && /^<\/?[a-z]{0,8}$/i.test(this.rest.slice(start)) ? start : this.rest.length;
    if (!this.inside) said += this.rest.slice(0, keep);
    this.rest = this.rest.slice(keep);
    return said;
  }

  end() {
    return this.inside ? '' : this.rest;
  }
}

/** The JSON object in an answer, whatever the model wrote around it. */
function readJson(text, schema) {
  try {
    const value = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    if ((schema?.required ?? []).every((key) => Object.hasOwn(value, key))) return value;
  } catch { /* said below */ }
  throw new MindError(UNUSABLE);
}

/** The messages for a server that cannot be told the form of the answer: then the instructions say it. */
function inWords({ messages, response_format: form }) {
  if (!form) return messages;
  const [system, ...rest] = messages;
  const rule = `Answer with one JSON object and nothing else. It must fit this JSON schema:\n${JSON.stringify(form.json_schema.schema)}`;
  return [{ ...system, content: `${system.content}\n\n${rule}` }, ...rest];
}

/** The pieces of a streamed answer, as the objects in its "data:" lines. */
async function* events(body) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const bytes of body) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const data = /^data:\s*(\{.*)/.exec(line)?.[1];
      if (data) yield JSON.parse(data);
    }
  }
}

/**
 * @param {object} [options]
 * @param {object} [options.env] - where the LLM_ settings are
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {number} [options.notYetMs] - how long to wait before asking a server again that says "not now"
 */
export function createMind({ env = process.env, fetch = globalThis.fetch, notYetMs = NOT_YET_MS } = {}) {
  let known = null;       // { target, error, at }: what the last look found
  let looking = null;
  let streams = 0;        // answers that somebody is listening to right now
  const background = new Set(); // { stop } for work that steps aside for those
  const waiting = new Set();

  const key = () => env.LLM_API_KEY || '';
  const headers = () => ({ 'Content-Type': 'application/json', ...(key() && { Authorization: `Bearer ${key()}` }) });

  async function read(url) {
    const response = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(LOOK_MS) });
    if (response.status === 401 || response.status === 403) throw new MindError(WANTS_KEY);
    return response.ok ? response.json().catch(() => null) : null;
  }

  /**
   * What this server can chat with, best choice first.
   * @returns {Promise<{ names: string[], all: string[]|null, room?: Map<string, number> }>} all: every model it
   *   has, if it says so; room: how many tokens fit in each model that is loaded
   */
  async function models(base) {
    const listed = await read(`${base}/models`); // the only one that every server has, so it goes first
    const root = base.replace(/\/v\d+$/, '');
    const extra = (path) => read(root + path).catch(() => null);

    const ollama = await extra('/api/tags');
    if (Array.isArray(ollama?.models)) {
      const running = (await extra('/api/ps'))?.models ?? [];
      const loaded = new Set(running.map(({ name }) => name));
      const names = ollama.models
        .filter(({ name, capabilities }) => (capabilities ? capabilities.includes('completion') : !NOT_FOR_CHAT.test(name)))
        .map(({ name, size }) => ({ name, loaded: loaded.has(name), heavy: size > os.totalmem() * MEMORY_SHARE }));
      return { names: inOrder(names), all: ollama.models.map(({ name }) => name), room: new Map(running.map((model) => [model.name, model.context_length])) };
    }
    const lmStudio = await extra('/api/v0/models');
    if (Array.isArray(lmStudio?.data)) {
      const names = lmStudio.data
        .filter(({ id, type }) => (type ? type === 'llm' || type === 'vlm' : !NOT_FOR_CHAT.test(id)))
        .map(({ id, state }) => ({ name: id, loaded: state === 'loaded' }));
      return { names: inOrder(names), all: lmStudio.data.map(({ id }) => id), room: new Map(lmStudio.data.map((model) => [model.id, model.loaded_context_length])) };
    }
    const names = (Array.isArray(listed?.data) ? listed.data : []).map(({ id }) => ({ name: id }));
    return { names: inOrder(names.filter(({ name }) => !NOT_FOR_CHAT.test(name))), all: null };
  }

  /** Loaded models first: loading another takes long, and may push that one out. */
  function inOrder(models) {
    const rank = ({ name, loaded, heavy }) => (loaded ? 0 : 1) + (heavy ? 4 : 0) + (FOR_CODE.test(name) ? 2 : 0);
    return models.map((model, i) => [rank(model), i, model.name]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , name]) => name);
  }

  async function lookAt(base) {
    const { names, all, room } = await models(base);
    const roomFor = (model) => room?.get(model) ?? room?.get(`${model}:latest`) ?? null;
    const wanted = env.LLM_MODEL || '';
    if (wanted) {
      // A server that does not say what it has may still know the name
      if (all && !all.includes(wanted) && !all.includes(`${wanted}:latest`)) throw new MindError(notInstalled(wanted));
      return { base, model: wanted, room: roomFor(wanted) };
    }
    if (!names.length) throw new MindError(NO_MODEL);
    // Changing models during a show would mean a long silence
    const before = known?.target?.base === base ? known.target.model : null;
    const model = names.includes(before) ? before : names[0];
    return { base, model, room: roomFor(model) };
  }

  async function look() {
    const bases = env.LLM_BASE_URL ? [env.LLM_BASE_URL.replace(/\/+$/, '')] : PLACES;
    let error = null;
    for (const base of bases) {
      try {
        const found = await lookAt(base);
        const same = known?.target?.base === found.base && known.target.model === found.model;
        if (same) known.target.room = found.room;
        return { target: same ? known.target : { ...found, extras: true, unopened: false }, error: null, at: Date.now() };
      } catch (problem) {
        // Something that is there but cannot be used says more than something absent
        if (problem instanceof MindError) error ??= problem;
      }
    }
    return { target: null, error: error ?? new MindError(NOBODY), at: Date.now() };
  }

  /** @returns {Promise<{ base: string, model: string, room: number|null, extras: boolean, unopened: boolean }>} */
  async function find() {
    const fresh = known && Date.now() - known.at < (known.target ? TRUST_MS : TRUST_FAILURE_MS);
    if (!fresh) {
      looking ??= look().then((found) => { known = found; }).finally(() => { looking = null; });
      await looking;
    }
    if (!known.target) throw known.error;
    return known.target;
  }

  /** Send a request. Settings that this server does not know are left out the second time. */
  async function send(target, body, signal) {
    const post = async (more) => {
      for (let tries = 1; ; tries += 1) {
        const response = await fetch(`${target.base}/chat/completions`, {
          method: 'POST', headers: headers(), body: JSON.stringify({ model: target.model, ...body, ...more }), signal
        });
        if (response.status !== 503 || tries === NOT_YET_TRIES) return response;
        await response.body?.cancel();
        await pause(notYetMs, undefined, { signal });
      }
    };
    const brisk = { reasoning_effort: 'none', ...(!target.base.includes(':11434') && { chat_template_kwargs: { enable_thinking: false } }) };
    const plain = { response_format: undefined, messages: inWords(body) };
    let response = await post(target.extras ? brisk : plain);
    if ([400, 422].includes(response.status) && target.extras) {
      await response.body?.cancel();
      response = await post(plain);
      if (response.ok) target.extras = false;
    }
    if (response.ok) return response;
    await response.body?.cancel();
    known = null; // look again next time: it may have been replaced
    if (response.status === 401 || response.status === 403) throw new MindError(WANTS_KEY);
    if (response.status === 404) throw new MindError(notInstalled(target.model));
    throw new MindError(`The language model answered with an error (${response.status}). Check that it is loaded.`);
  }

  /** Run work with a time limit, and turn every failure into plain words. */
  function limited(signal, timeoutMs) {
    const stop = new AbortController();
    const end = () => stop.abort();
    const timer = setTimeout(end, timeoutMs);
    signal?.addEventListener('abort', end);
    if (signal?.aborted) end();
    return {
      signal: stop.signal,
      done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', end);
        stop.abort(); // a server goes on writing until nobody listens
      },
      explain(error) {
        if (signal?.aborted) return new MindError('Stopped.', { stopped: true });
        if (stop.signal.aborted) return new MindError(TOO_LONG);
        if (error instanceof MindError) return error;
        known = null;
        return new MindError(NOBODY);
      }
    };
  }

  /**
   * An answer, piece by piece.
   * @param {object} request
   * @param {string} request.system
   * @param {Array<{ role: 'user'|'assistant', content: string }>} request.messages
   * @param {number} [request.maxTokens]
   * @param {number} [request.temperature]
   * @param {AbortSignal} [request.signal]
   * @param {number} [request.timeoutMs] - for the whole answer
   * @returns {AsyncGenerator<string>}
   */
  async function* stream(request) {
    streams += 1;
    for (const work of background) work.stop();
    try {
      yield* write(request);
    } finally {
      streams -= 1;
      if (!streams) for (const go of [...waiting]) go();
    }
  }

  async function* write({ system, messages, maxTokens = 300, temperature = 0.4, signal, timeoutMs = ANSWER_MS }) {
    const limit = limited(signal, timeoutMs);
    try {
      const target = await find();
      limit.signal.throwIfAborted();
      const response = await send(target, {
        messages: [{ role: 'system', content: system }, ...messages],
        max_tokens: maxTokens,
        temperature,
        stream: true
      }, limit.signal);
      const filter = new ThoughtFilter(target.unopened);
      for await (const event of events(response.body)) {
        if (event.error) throw new MindError('The language model stopped with an error. Check that it is loaded.');
        const text = event.choices?.[0]?.delta?.content;
        const said = typeof text === 'string' ? filter.feed(text) : '';
        if (filter.unopened) {
          target.unopened = true;
          throw new MindError(UNUSABLE);
        }
        if (said) yield said;
      }
      limit.signal.throwIfAborted();
      const last = filter.end();
      if (last) yield last;
    } catch (error) {
      throw limit.explain(error);
    } finally {
      limit.done();
    }
  }

  /**
   * Load the model, and let it read `system` once so that the first real answer
   * starts sooner. Call it again every few minutes to keep the model loaded.
   * Nobody is listening yet, so background work goes on meanwhile.
   */
  async function warm({ system = 'Answer briefly.', signal } = {}) {
    const target = await find();
    let length = 0;
    try {
      const request = { system, messages: [{ role: 'user', content: 'Reply with the single word: ready' }], maxTokens: 200, signal, timeoutMs: 3 * ANSWER_MS };
      for await (const text of write(request)) length += text.length;
    } catch (error) {
      if (!target.unopened) throw error; // else that is what we wanted to know
    }
    // One word that takes this long is a model thinking aloud without saying so
    if (length > 400) target.unopened = true;
    if (known) known.at = -Infinity; // now that it is loaded, the server can say how much fits in it
  }

  async function complete({ system, content, schema, maxTokens, temperature }, limit) {
    const response = await send(await find(), {
      messages: [{ role: 'system', content: system }, { role: 'user', content }],
      max_tokens: maxTokens,
      temperature,
      ...(schema && { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } })
    }, limit.signal);
    const text = (await response.json()).choices?.[0]?.message?.content;
    return readJson(typeof text === 'string' ? text.slice(text.lastIndexOf('</think>') + 1) : '', schema);
  }

  const untilQuiet = (signal) => new Promise((resolve) => {
    const go = () => {
      waiting.delete(go);
      signal.removeEventListener('abort', go);
      resolve();
    };
    waiting.add(go);
    signal.addEventListener('abort', go);
  });

  /**
   * One answer as an object.
   * @param {object} request
   * @param {string} request.system
   * @param {string} request.content
   * @param {object} [request.schema] - JSON schema of the answer; `required` is checked, the rest is up to you
   * @param {number} [request.maxTokens]
   * @param {number} [request.temperature]
   * @param {AbortSignal} [request.signal]
   * @param {number} [request.timeoutMs]
   * @param {boolean} [request.background] - nobody waits for this: it steps aside while
   *   stream() answers somebody, and starts over after that
   */
  async function ask({ system, content, schema, maxTokens = 2000, temperature = 0.3, signal, timeoutMs = ANSWER_MS, background: patient = false }) {
    const request = { system, content, schema, maxTokens, temperature };
    const limit = limited(signal, timeoutMs);
    try {
      for (;;) {
        while (patient && streams && !limit.signal.aborted) await untilQuiet(limit.signal);
        limit.signal.throwIfAborted();
        if (!patient) return await complete(request, limit);
        const turn = new AbortController();
        const work = { stop: () => turn.abort() };
        const end = () => turn.abort();
        limit.signal.addEventListener('abort', end);
        background.add(work);
        try {
          return await complete(request, { signal: turn.signal });
        } catch (error) {
          if (!turn.signal.aborted || limit.signal.aborted) throw error;
        } finally {
          background.delete(work);
          limit.signal.removeEventListener('abort', end);
        }
      }
    } catch (error) {
      throw limit.explain(error);
    } finally {
      limit.done();
    }
  }

  return {
    stream,
    ask,
    warm,
    /**
     * How many tokens a question and its answer can have together, or null when the
     * server does not say. Many servers silently cut what is longer, and begin with
     * the instructions.
     */
    room: async () => (await find()).room,
    /** @returns {Promise<{ ready: boolean, message: string|null, model: string|null }>} message: what to do about it */
    async status() {
      try {
        const { model } = await find();
        return { ready: true, message: null, model };
      } catch (error) {
        return { ready: false, message: error.message, model: null };
      }
    }
  };
}

export default { createMind, MindError };
