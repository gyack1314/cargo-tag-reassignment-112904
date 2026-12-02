import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/model.mjs';
import { Engine, runConfig } from '../src/engine.mjs';

test('内置场景：局部换写后换标签，最终只能在新读头出闸', async () => {
  const config = await loadConfig();
  const result = runConfig(config);

  assert.deepEqual(result.trace.map(entry => entry.type),
    ['reassign', 'write', 'partial', 'read', 'remove', 'writeAll', 'mount', 'read']);

  // 改派时的安排：在 t1 上只改写 route 区，电量刚好够；旧读头不能读取替代码，应更换可受理口。
  const plan = result.trace[0].plan;
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.writes, ['route']);
  assert.equal(plan.code.code, 'F38');
  assert.deepEqual(plan.code.identifiableAt, ['new']);
  assert.deepEqual(plan.gateAdvice.accept, ['new']);
  assert.match(plan.gateAdvice.说明, /更换可受理口/);

  // 局部换写后的复核：t1 电量耗尽，换 t2 并记录与原件的关系。
  const review = result.trace[2].review;
  assert.equal(review.decision, 'replace');
  assert.equal(review.replacement, 't2');
  assert.equal(review.replaces, 't1');
  assert.match(review.说明, /原序号 t1/);
  assert.match(review.说明, /确认实际身份/);

  // 旧读头读到局部写入的 t1：车次区不可信，但核对区能确认身份。
  const firstRead = result.trace[3];
  assert.equal(firstRead.fields.route.read, false);
  assert.match(firstRead.fields.route.reason, /局部写入/);
  assert.deepEqual(firstRead.fields.check, { read: true, code: 'X' });
  assert.equal(firstRead.gate.ok, false);

  // 新读头读到 t2：车次与身份都确认，可出闸。
  const lastRead = result.trace[7];
  assert.equal(lastRead.fields.route.destination, 'b');
  assert.equal(lastRead.gate.ok, true);

  // 出闸核对：只能在新读头出闸；旧读头处提示更换可受理口。
  const gate = result.gate.X;
  assert.deepEqual(gate.eligibleAt, ['new']);
  assert.equal(gate.readers.old.ok, false);
  assert.match(gate.readers.old.reasons.join(), /无法识别车次码 F38/);
  assert.ok(gate.readers.old.advice.some(item => /更换可受理口：new/.test(item)));

  // 有效去向唯一：旧标签上不相容的码（3/a 及局部写入）不作数。
  assert.deepEqual(gate.validDestinations, [{ tag: 't2', code: 'F38', destination: 'b' }]);

  // 同一箱被两台读头看到仍只有一件。
  assert.deepEqual(Object.keys(result.boxes), ['X']);
  assert.equal(result.boxes.X.sightings, 2);
  assert.deepEqual(result.boxes.X.lineage, ['t1', 't2']);

  // 标签状态：电量、关系、退役。
  assert.equal(result.tags.t1.电量可用额度, 0);
  assert.equal(result.tags.t1.retired, true);
  assert.equal(result.tags.t1.replacedBy, 't2');
  assert.equal(result.tags.t1.可写区.route.status, 'partial');
  assert.equal(result.tags.t2.电量可用额度, 1);
  assert.equal(result.tags.t2.replaces, 't1');
  assert.equal(result.tags.t2.原序号, 't2');
  assert.equal(result.tags.t2.显示区, 'b/F38');
  assert.equal(result.tags.t2.读头支持格式.old.当前车次码, '不可识别：读头 old 不支持 full 码制');
  assert.equal(result.tags.t2.读头支持格式.new.当前车次码, '可识别');
});

test('旧标签已拆而新标签还未安装：办公室车次不算可出闸', async () => {
  const config = await loadConfig();
  const engine = new Engine(config);
  engine.run(config.events.slice(0, 5)); // reassign, write, partial, read, remove
  assert.equal(engine.boxes.get('X').assignment, 'b');
  assert.equal(engine.boxes.get('X').mounted, null);
  for (const readerId of Object.keys(config.readers)) {
    const decision = engine.gateDecision('X', readerId);
    assert.equal(decision.ok, false);
    assert.match(decision.reasons.join(), /没有已挂载的标签/);
  }
  assert.deepEqual(engine.validDestinations('X'), []);
});

test('电量够补写时保留原标签，补写后可出闸', async () => {
  const config = await loadConfig();
  config.devices.t1.batteryWrites = 2;
  const engine = new Engine(config);
  engine.run([['reassign', 'X', 'b'], ['write', 't1', 'route'], ['partial', 't1']]);
  const review = engine.trace.at(-1).review;
  assert.equal(review.decision, 'rewrite');
  assert.deepEqual(review.areas, ['route']);
  engine.run([['write', 't1', 'route']]);
  assert.equal(engine.tags.get('t1').battery, 0);
  assert.equal(engine.tags.get('t1').areas.route.status, 'intact');
  const decision = engine.gateDecision('X', 'new');
  assert.equal(decision.ok, true);
  assert.equal(engine.gateDecision('X', 'old').ok, false);
});

test('没有任何读头能识别车次码时只能暂留，写入被拒绝', async () => {
  const config = await loadConfig();
  delete config.readers.new; // 只剩旧读头（仅 short），码表 r2 未启用
  const engine = new Engine(config);
  engine.run([['reassign', 'X', 'b']]);
  const plan = engine.trace.at(-1).plan;
  assert.equal(plan.feasible, false);
  assert.match(plan.说明.join(), /暂留/);
  engine.run([['write', 't1', 'route']]);
  const refused = engine.trace.at(-1);
  assert.equal(refused.type, 'refused');
  assert.match(refused.说明, /没有任何读头能真正识别的码/);
  assert.equal(engine.tags.get('t1').battery, 1);
});

test('启用码表 r2 后旧读头可识别替代码 8', async () => {
  const config = await loadConfig();
  delete config.readers.new;
  config.activeMappings.add('r2');
  const engine = new Engine(config);
  engine.run([['reassign', 'X', 'b'], ['write', 't1', 'route'], ['read', 'old', 't1']]);
  const read = engine.trace.at(-1);
  assert.equal(read.fields.route.code, '8');
  assert.equal(read.fields.route.destination, 'b');
  assert.equal(engine.gateDecision('X', 'old').ok, true);
});

test('替换标签没有核对区时，出闸必须确认实际身份', async () => {
  const config = await loadConfig();
  config.devices.t2.areas = ['route'];
  const result = runConfig(config);
  assert.deepEqual(result.gate.X.eligibleAt, []);
  assert.match(result.gate.X.readers.new.reasons.join(), /确认实际身份/);
  assert.match(result.trace[2].review.说明, /没有核对区/);
});

test('电量不够写满所有区时拒绝 writeAll，额度不扣', async () => {
  const config = await loadConfig();
  const engine = new Engine(config);
  engine.run([['writeAll', 't1']]); // t1 只有 1 个区的额度，却有两个可写区
  const refused = engine.trace.at(-1);
  assert.equal(refused.type, 'refused');
  assert.match(refused.说明, /不足以写满 2 个区/);
  assert.equal(engine.tags.get('t1').battery, 1);
});

test('未关联箱件的标签写入被拒绝', async () => {
  const config = await loadConfig();
  const engine = new Engine(config);
  engine.run([['write', 't2', 'route']]);
  assert.equal(engine.trace.at(-1).type, 'refused');
  assert.equal(engine.tags.get('t2').battery, 3);
});

test('读到未关联箱件的标签不新建箱件', async () => {
  const config = await loadConfig();
  const engine = new Engine(config);
  engine.run([['read', 'new', 't2']]);
  const read = engine.trace.at(-1);
  assert.equal(read.box, null);
  assert.match(read.说明, /不新建箱件/);
  assert.equal(engine.boxes.size, 1);
});

test('事件错误指出序号，挂载冲突被拒绝', async () => {
  const config = await loadConfig();
  const engine = new Engine(config);
  assert.throws(() => engine.run([['jump', 'X']]), /第 1 个事件.*未知事件类型/);
  assert.throws(() => engine.run([['mount', 't2', 'X']]), /已挂标签 t1/);
  assert.throws(() => engine.run([['read', 'ghost', 't1']]), /读头 ghost 不存在/);
});
