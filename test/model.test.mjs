import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseOption, identifiability, loadConfig, normalizeConfig } from '../src/model.mjs';

const base = () => ({
  devices: { t: { batteryWrites: 1, areas: ['route'] } },
  readers: { r: ['short'] },
  routes: { a: { code: '1', format: 'short' } },
  initial: { box: 'X', mounted: 't', route: 'a' },
  events: [],
});

test('内置资料可接入，替代码归入本码去向', async () => {
  const config = await loadConfig();
  assert.equal(config.routes.a.destination, 'a');
  assert.equal(config.routes.b.destination, 'b');
  assert.equal(config.routes.bShortFallback.destination, 'b');
  assert.deepEqual([...config.activeMappings], ['r1']);
});

test('真正可识别：码制、码表启用、限定读头缺一不可', async () => {
  const config = await loadConfig();
  const full = config.routes.b;
  const fallback = config.routes.bShortFallback;
  assert.equal(identifiability(config, full, 'new').ok, true);
  assert.match(identifiability(config, full, 'old').reason, /不支持 full 码制/);
  assert.match(identifiability(config, fallback, 'old').reason, /码表 r2 未启用/);
  config.activeMappings.add('r2');
  assert.equal(identifiability(config, fallback, 'old').ok, true);
  assert.match(identifiability(config, fallback, 'new').reason, /仅限读头 old/);
});

test('选码：优先可识别的本码，本码不可识别时用替代码', async () => {
  const config = await loadConfig();
  let choice = chooseOption(config, 'b');
  assert.equal(choice.option.code, 'F38');
  assert.deepEqual(choice.readers, ['new']);
  assert.ok(choice.notes.some(note => note.includes('8') && note.includes('r2')));
  delete config.readers.new;
  assert.equal(chooseOption(config, 'b').option, null);
  config.activeMappings.add('r2');
  choice = chooseOption(config, 'b');
  assert.equal(choice.option.code, '8');
  assert.deepEqual(choice.readers, ['old']);
});

test('资料校验指出文件和具体问题', () => {
  assert.throws(() => normalizeConfig(null), /tags\.json/);
  assert.throws(() => normalizeConfig({ ...base(), devices: {} }), /tags\.json.*devices 应为非空对象/);
  assert.throws(
    () => normalizeConfig({ ...base(), devices: { t: { batteryWrites: -1, areas: ['route'] } } }),
    /batteryWrites 应为非负整数/,
  );
  assert.throws(
    () => normalizeConfig({ ...base(), routes: { a: { code: '1', format: 'short', requiresReader: 'ghost' } } }),
    /requiresReader ghost 不是已知读头/,
  );
  assert.throws(
    () => normalizeConfig({ ...base(), initial: { box: 'X', mounted: 'ghost', route: 'a' } }),
    /initial\.mounted ghost 不是已知设备/,
  );
  assert.throws(() => normalizeConfig({ ...base(), events: [['teleport', 'X']] }), /第 1 个事件的类型 teleport 未知/);
  assert.throws(() => normalizeConfig({ ...base(), events: [['write', 't']] }), /应有 2 个参数/);
  assert.doesNotThrow(() => normalizeConfig(base()));
});
