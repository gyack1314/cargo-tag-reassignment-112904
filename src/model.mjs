import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectInputs } from '../inspect-inputs.mjs';

export const INPUT_FILE = 'tags.json';

// 核对区统一使用短码制式，旧读头也能核对实际身份。
export const CHECK_FORMAT = 'short';

// 事件类型及参数个数（含事件名本身）。
export const OPS = {
  reassign: 3,
  write: 3,
  partial: 2,
  read: 3,
  remove: 2,
  writeAll: 2,
  mount: 3,
};

const bundled = fileURLToPath(new URL('../inputs/', import.meta.url));

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

// 标签接入：先走资料入口的外层检查，再读 tags.json 并做深度校验。
export async function loadConfig(directory = bundled) {
  const files = await inspectInputs(directory);
  if (!files.some(file => file.name === INPUT_FILE)) {
    throw new ConfigError(`资料目录缺少 ${INPUT_FILE}`);
  }
  let raw;
  try {
    raw = JSON.parse(await readFile(join(directory, INPUT_FILE), 'utf8'));
  } catch (error) {
    throw new ConfigError(`${INPUT_FILE}：${error.message}`);
  }
  return normalizeConfig(raw);
}

export function normalizeConfig(raw) {
  const fail = message => {
    throw new ConfigError(`${INPUT_FILE}：${message}`);
  };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('顶层应为对象');
  const { devices, readers, routes, initial, events = [], activeMappings = [] } = raw;

  if (devices === null || typeof devices !== 'object' || Array.isArray(devices) || !Object.keys(devices).length) {
    fail('devices 应为非空对象');
  }
  const normDevices = {};
  for (const [id, device] of Object.entries(devices)) {
    if (device === null || typeof device !== 'object' || Array.isArray(device)) fail(`设备 ${id} 应为对象`);
    const { batteryWrites, areas, serial } = device;
    if (!Number.isInteger(batteryWrites) || batteryWrites < 0) fail(`设备 ${id} 的 batteryWrites 应为非负整数`);
    if (!Array.isArray(areas) || !areas.length || areas.some(area => typeof area !== 'string' || !area)) {
      fail(`设备 ${id} 的 areas 应为非空字符串数组`);
    }
    if (new Set(areas).size !== areas.length) fail(`设备 ${id} 的 areas 有重复`);
    if (serial !== undefined && (typeof serial !== 'string' || !serial)) fail(`设备 ${id} 的 serial 应为非空字符串`);
    normDevices[id] = { batteryWrites, areas: [...areas], ...(serial !== undefined ? { serial } : {}) };
  }

  if (readers === null || typeof readers !== 'object' || Array.isArray(readers) || !Object.keys(readers).length) {
    fail('readers 应为非空对象');
  }
  const normReaders = {};
  for (const [id, formats] of Object.entries(readers)) {
    if (!Array.isArray(formats) || !formats.length || formats.some(format => typeof format !== 'string' || !format)) {
      fail(`读头 ${id} 应为非空字符串数组（支持的码制）`);
    }
    normReaders[id] = { id, formats: [...formats] };
  }

  if (routes === null || typeof routes !== 'object' || Array.isArray(routes) || !Object.keys(routes).length) {
    fail('routes 应为非空对象');
  }
  const normRoutes = {};
  for (const [id, route] of Object.entries(routes)) {
    if (route === null || typeof route !== 'object' || Array.isArray(route)) fail(`车次 ${id} 应为对象`);
    const { code, format, requiresReader, mappingRevision, destination } = route;
    if (typeof code !== 'string' || !code) fail(`车次 ${id} 的 code 应为非空字符串`);
    if (typeof format !== 'string' || !format) fail(`车次 ${id} 的 format 应为非空字符串`);
    if (requiresReader !== undefined && !normReaders[requiresReader]) {
      fail(`车次 ${id} 的 requiresReader ${requiresReader} 不是已知读头`);
    }
    if (mappingRevision !== undefined && (typeof mappingRevision !== 'string' || !mappingRevision)) {
      fail(`车次 ${id} 的 mappingRevision 应为非空字符串`);
    }
    if (destination !== undefined && (typeof destination !== 'string' || !routes[destination])) {
      fail(`车次 ${id} 的 destination ${destination} 不是已知车次`);
    }
    normRoutes[id] = {
      id,
      code,
      format,
      ...(requiresReader !== undefined ? { requiresReader } : {}),
      ...(mappingRevision !== undefined ? { mappingRevision } : {}),
      ...(destination !== undefined ? { destination } : {}),
    };
  }
  resolveDestinations(normRoutes);

  if (initial === null || typeof initial !== 'object' || Array.isArray(initial)) fail('initial 应为对象');
  const { box, mounted, route } = initial;
  if (typeof box !== 'string' || !box) fail('initial.box 应为非空字符串');
  if (!normDevices[mounted]) fail(`initial.mounted ${mounted} 不是已知设备`);
  if (!normRoutes[route]) fail(`initial.route ${route} 不是已知车次`);

  if (!Array.isArray(events)) fail('events 应为数组');
  events.forEach((event, index) => {
    if (!Array.isArray(event) || !event.length) fail(`第 ${index + 1} 个事件应为非空数组`);
    const [op, ...args] = event;
    const arity = OPS[op];
    if (arity === undefined) fail(`第 ${index + 1} 个事件的类型 ${op} 未知`);
    if (event.length !== arity) fail(`第 ${index + 1} 个事件 ${op} 应有 ${arity - 1} 个参数`);
    if (args.some(arg => typeof arg !== 'string' || !arg)) fail(`第 ${index + 1} 个事件 ${op} 的参数应为非空字符串`);
  });

  if (!Array.isArray(activeMappings) || activeMappings.some(revision => typeof revision !== 'string' || !revision)) {
    fail('activeMappings 应为非空字符串组成的数组');
  }

  return {
    devices: normDevices,
    readers: normReaders,
    routes: normRoutes,
    initial: { box, mounted, route },
    events: events.map(event => [...event]),
    activeMappings: new Set(activeMappings),
  };
}

// 车次码的去向归属：显式 destination 优先；否则归入 id 是它最长前缀的本码（如 bShortFallback → b）；再否则自成去向。
function resolveDestinations(routes) {
  const ids = Object.keys(routes);
  for (const id of ids) {
    if (routes[id].destination !== undefined) continue;
    let base = null;
    for (const other of ids) {
      if (other !== id && id.startsWith(other) && (base === null || other.length > base.length)) base = other;
    }
    routes[id].destination = base ?? id;
  }
}

// 某去向的全部候选码：本码在前，替代码按 id 排序在后。
export function codeOptionsFor(config, destination) {
  return Object.values(config.routes)
    .filter(route => route.destination === destination)
    .sort((a, b) => {
      if (a.id === destination) return -1;
      if (b.id === destination) return 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

// 真正可识别：读头支持该码制、所需码表已启用、码不限定别的读头。
export function identifiability(config, option, readerId) {
  const reader = config.readers[readerId];
  if (!reader) return { ok: false, reason: `读头 ${readerId} 不存在` };
  if (!reader.formats.includes(option.format)) {
    return { ok: false, reason: `读头 ${readerId} 不支持 ${option.format} 码制` };
  }
  if (option.mappingRevision && !config.activeMappings.has(option.mappingRevision)) {
    return { ok: false, reason: `码表 ${option.mappingRevision} 未启用` };
  }
  if (option.requiresReader && option.requiresReader !== readerId) {
    return { ok: false, reason: `该码仅限读头 ${option.requiresReader} 使用` };
  }
  return { ok: true };
}

// 为去向选码：只选至少一台读头能真正识别的码，本码优先，其次替代码。
export function chooseOption(config, destination) {
  const notes = [];
  let chosen = null;
  for (const option of codeOptionsFor(config, destination)) {
    const usable = [];
    const reasons = [];
    for (const readerId of Object.keys(config.readers)) {
      const result = identifiability(config, option, readerId);
      if (result.ok) usable.push(readerId);
      else reasons.push(`读头 ${readerId}：${result.reason}`);
    }
    if (usable.length && !chosen) {
      chosen = { option, readers: usable };
    } else if (!usable.length) {
      notes.push(`码 ${option.code}（${option.id}）现在任何读头都无法识别（${reasons.join('；')}）`);
    } else {
      notes.push(`码 ${option.code}（${option.id}）可被 ${usable.join('、')} 识别，但优先采用 ${chosen.option.code}`);
    }
  }
  if (!chosen) notes.push(`车次 ${destination} 没有真正可识别的码`);
  return { option: chosen ? chosen.option : null, readers: chosen ? chosen.readers : [], notes };
}
