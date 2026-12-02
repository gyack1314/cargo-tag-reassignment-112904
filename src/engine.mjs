import { CHECK_FORMAT, OPS, chooseOption, identifiability } from './model.mjs';

// 引擎：标签状态、改派计划、实际写与拆装、读头归并、出闸核对。
export class Engine {
  constructor(config) {
    this.config = config;
    this.boxes = new Map();
    this.tags = new Map();
    this.trace = [];
    this.step = 0;
    for (const [id, device] of Object.entries(config.devices)) {
      this.tags.set(id, {
        id,
        serial: device.serial ?? id,
        battery: device.batteryWrites,
        areaDefs: [...device.areas],
        areas: {},
        mountedOn: null,
        reservedFor: null,
        replaces: null,
        replacedBy: null,
        retired: false,
        detached: false,
        display: '（空）',
        lastWrites: [],
      });
    }
    const { box: boxId, mounted, route } = config.initial;
    const box = this.#ensureBox(boxId);
    box.assignment = route;
    const tag = this.#tag(mounted);
    this.#factoryWrite(tag, boxId, route);
    this.#mount(tag, box);
  }

  // 逐个执行事件；出错时指出是第几个事件。
  run(events) {
    for (const event of events) this.#dispatch(event);
    return this;
  }

  // 配置：为箱件当前去向给出真正可识别且能在现有额度写入的安排。
  plan(boxId) {
    const box = this.boxes.get(boxId);
    const destination = box.assignment;
    const choice = chooseOption(this.config, destination);
    const plan = {
      box: boxId,
      destination,
      feasible: false,
      tag: null,
      writes: [],
      code: null,
      notes: choice.notes,
      gateAdvice: null,
      说明: [],
    };
    if (!choice.option) {
      plan.说明.push(`车次 ${destination} 没有任何读头能真正识别的码，箱 ${boxId} 暂留，不安排写入`);
      return plan;
    }
    plan.code = {
      option: choice.option.id,
      code: choice.option.code,
      format: choice.option.format,
      identifiableAt: choice.readers,
    };
    plan.gateAdvice = this.gateAdvice(choice.option);
    const mounted = box.mounted ? this.#tag(box.mounted) : null;
    if (mounted) {
      const needed = this.#writesNeeded(mounted, boxId, destination);
      if (mounted.battery >= needed.length) {
        plan.feasible = true;
        plan.tag = mounted.id;
        plan.writes = needed;
        plan.说明.push(needed.length
          ? `在已挂载标签 ${mounted.id} 上改写 ${needed.join('、')} 区（电量可用额度 ${mounted.battery} ≥ ${needed.length}）`
          : `已挂载标签 ${mounted.id} 的内容与去向一致，无需改写`);
      } else {
        plan.说明.push(`已挂载标签 ${mounted.id} 需改写 ${needed.length} 个区，但电量可用额度只有 ${mounted.battery}，应换标签`);
        const spare = this.#pickSpare(mounted.id);
        if (spare) {
          plan.feasible = true;
          plan.tag = spare.id;
          plan.writes = [...spare.areaDefs];
          plan.说明.push(`选用备用标签 ${spare.id}（接替 ${mounted.id}），需写入 ${spare.areaDefs.join('、')} 区（电量 ${spare.battery} ≥ ${spare.areaDefs.length}）`);
        } else {
          plan.说明.push('没有可用的备用标签，暂留');
        }
      }
    } else {
      const spare = this.#pickSpare(null);
      if (spare) {
        plan.feasible = true;
        plan.tag = spare.id;
        plan.writes = [...spare.areaDefs];
        plan.说明.push(`箱 ${boxId} 未挂标签，选用备用标签 ${spare.id}，需写入 ${spare.areaDefs.join('、')} 区（电量 ${spare.battery} ≥ ${spare.areaDefs.length}）`);
      } else {
        plan.说明.push(`箱 ${boxId} 未挂标签且没有可用的备用标签，暂留`);
      }
    }
    return plan;
  }

  // 旧读头不能读取替代码时：有其他可识别该码的读头就更换可受理口，否则暂留。
  gateAdvice(option) {
    const accept = [];
    const reject = [];
    for (const readerId of Object.keys(this.config.readers)) {
      const result = identifiability(this.config, option, readerId);
      if (result.ok) accept.push(readerId);
      else reject.push({ reader: readerId, reason: result.reason });
    }
    if (!accept.length) {
      return { hold: true, accept, reject, 说明: `任何读头都无法识别码 ${option.code}（${option.format}），只能暂留` };
    }
    const 说明 = reject.length
      ? `码 ${option.code} 的可受理口：${accept.join('、')}；${reject.map(item => `读头 ${item.reader} 不能读取替代码（${item.reason}）`).join('；')}，应更换可受理口到 ${accept.join('、')}`
      : `码 ${option.code} 所有读头都可识别`;
    return { hold: false, accept, reject, 说明 };
  }

  // 出闸核对：只认当前读头、已启用码表和已挂载标签。
  gateDecision(boxId, readerId) {
    const box = this.boxes.get(boxId);
    const reasons = [];
    const advice = [];
    if (!box.mounted) {
      reasons.push('没有已挂载的标签（旧标签已拆或新标签未装），办公室提交的车次不等于可出闸');
      advice.push('完成写入并挂载后再出闸');
      return { box: boxId, reader: readerId, ok: false, reasons, advice };
    }
    const tag = this.#tag(box.mounted);
    const route = tag.areas.route;
    if (!route) {
      reasons.push('车次区未写入');
    } else if (route.status !== 'intact') {
      reasons.push('车次区只写成功了一部分，读取不可信');
      advice.push('回工位复核：电量够就补写，确实不足就换标签');
    } else {
      const option = this.config.routes[route.optionId];
      const result = identifiability(this.config, option, readerId);
      if (!result.ok) {
        reasons.push(`读头 ${readerId} 无法识别车次码 ${route.code}：${result.reason}`);
        const guidance = this.gateAdvice(option);
        advice.push(guidance.hold ? '暂留：当前没有任何读头可识别该码' : `更换可受理口：${guidance.accept.join('、')}`);
      } else if (route.destination !== box.assignment) {
        reasons.push(`闸口读到的去向 ${route.destination} 与改派车次 ${box.assignment} 不一致`);
        advice.push('按最新改派改写标签后再出闸');
      }
    }
    const check = tag.areas.check;
    if (tag.areaDefs.includes('check')) {
      if (!check) {
        reasons.push('核对区未写入，无法确认实际身份');
      } else if (check.status !== 'intact') {
        reasons.push('核对区只写成功了一部分，无法确认实际身份');
      } else if (!this.config.readers[readerId].formats.includes(check.format)) {
        reasons.push(`读头 ${readerId} 读不了核对区（${check.format} 码制），无法确认实际身份`);
      } else if (check.code !== boxId) {
        reasons.push(`核对区身份 ${check.code} 与箱 ${boxId} 不符`);
      }
    } else if (tag.replaces) {
      reasons.push('替换标签没有核对区，换标签后出闸必须能确认实际身份');
    }
    return { box: boxId, reader: readerId, ok: reasons.length === 0, reasons, advice };
  }

  // 有效去向只来自当前已挂载标签的完好车次区；退役/已拆标签上的不相容码不作数。
  validDestinations(boxId) {
    const box = this.boxes.get(boxId);
    if (!box || !box.mounted) return [];
    const tag = this.#tag(box.mounted);
    const route = tag.areas.route;
    if (!route || route.status !== 'intact') return [];
    return [{ tag: tag.id, code: route.code, destination: route.destination }];
  }

  // 查询哪些箱可真正出闸。
  gateReport() {
    const report = {};
    for (const [id, box] of this.boxes) {
      const readers = {};
      const eligibleAt = [];
      for (const readerId of Object.keys(this.config.readers)) {
        const decision = this.gateDecision(id, readerId);
        readers[readerId] = decision;
        if (decision.ok) eligibleAt.push(readerId);
      }
      report[id] = {
        assignment: box.assignment,
        mounted: box.mounted,
        validDestinations: this.validDestinations(id),
        eligibleAt,
        readers,
      };
    }
    return report;
  }

  // 标签状态：可写区、电量可用额度、原序号、显示区、读头支持格式。
  tagStatus(tagId) {
    const tag = this.#tag(tagId);
    const areas = {};
    for (const name of tag.areaDefs) {
      const area = tag.areas[name];
      areas[name] = area
        ? { code: area.code, format: area.format, status: area.status, destination: area.destination }
        : { status: 'empty' };
    }
    const route = tag.areas.route;
    const readerView = {};
    for (const [readerId, reader] of Object.entries(this.config.readers)) {
      let current = '车次区无内容';
      if (route && route.status === 'intact') {
        const result = identifiability(this.config, this.config.routes[route.optionId], readerId);
        current = result.ok ? '可识别' : `不可识别：${result.reason}`;
      } else if (route) {
        current = '车次区不可靠（局部写入）';
      }
      readerView[readerId] = { 支持格式: [...reader.formats], 当前车次码: current };
    }
    return {
      id: tag.id,
      可写区: areas,
      电量可用额度: tag.battery,
      原序号: tag.serial,
      显示区: tag.display,
      读头支持格式: readerView,
      mountedOn: tag.mountedOn,
      reservedFor: tag.reservedFor,
      replaces: tag.replaces,
      replacedBy: tag.replacedBy,
      retired: tag.retired,
      detached: tag.detached,
    };
  }

  report() {
    const boxes = {};
    for (const [id, box] of this.boxes) {
      boxes[id] = {
        assignment: box.assignment,
        mounted: box.mounted,
        lineage: [...box.lineage],
        sightings: box.sightings,
      };
    }
    const tags = {};
    for (const id of this.tags.keys()) tags[id] = this.tagStatus(id);
    return { trace: this.trace, boxes, tags, gate: this.gateReport() };
  }

  #ensureBox(id) {
    if (!this.boxes.has(id)) {
      this.boxes.set(id, { id, assignment: null, mounted: null, lineage: [], sightings: 0 });
    }
    return this.boxes.get(id);
  }

  #tag(id) {
    const tag = this.tags.get(id);
    if (!tag) throw new Error(`标签 ${id} 不存在`);
    return tag;
  }

  #push(entry) {
    this.trace.push({ step: this.step, ...entry });
  }

  #dispatch(event) {
    this.step += 1;
    try {
      const [op] = event;
      if (OPS[op] === undefined) throw new Error(`未知事件类型 ${op}`);
      if (event.length !== OPS[op]) throw new Error(`事件 ${op} 应有 ${OPS[op] - 1} 个参数`);
      switch (op) {
        case 'reassign': return this.#onReassign(event);
        case 'write': return this.#onWrite(event);
        case 'partial': return this.#onPartial(event);
        case 'read': return this.#onRead(event);
        case 'remove': return this.#onRemove(event);
        case 'writeAll': return this.#onWriteAll(event);
        case 'mount': return this.#onMount(event);
        default: throw new Error(`未知事件类型 ${op}`);
      }
    } catch (error) {
      throw new Error(`第 ${this.step} 个事件 ${JSON.stringify(event)}：${error.message}`, { cause: error });
    }
  }

  // 出厂状态：按初始车次写好各可写区，不消耗电量可用额度。
  #factoryWrite(tag, boxId, routeId) {
    const choice = chooseOption(this.config, routeId);
    if (choice.option && tag.areaDefs.includes('route')) {
      tag.areas.route = {
        code: choice.option.code,
        format: choice.option.format,
        destination: routeId,
        optionId: choice.option.id,
        status: 'intact',
      };
      tag.display = `${routeId}/${choice.option.code}`;
    }
    if (tag.areaDefs.includes('check')) {
      tag.areas.check = { code: boxId, format: CHECK_FORMAT, destination: null, optionId: null, status: 'intact' };
    }
  }

  #writesNeeded(tag, boxId, destination) {
    const needed = [];
    for (const name of tag.areaDefs) {
      const area = tag.areas[name];
      if (name === 'route') {
        if (!area || area.status !== 'intact' || area.destination !== destination) needed.push(name);
      } else if (!area || area.status !== 'intact' || area.code !== boxId) {
        needed.push(name);
      }
    }
    return needed;
  }

  // 备用标签：未挂载、未预留、未退役，且电量够写满自己的全部可写区。
  #pickSpare(excludeId) {
    const spares = [...this.tags.values()]
      .filter(tag => tag.id !== excludeId
        && !tag.mountedOn
        && !tag.reservedFor
        && !tag.retired
        && tag.areaDefs.includes('route')
        && tag.battery >= tag.areaDefs.length)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return spares[0] ?? null;
  }

  #contentFor(areaName, box) {
    if (areaName === 'route') {
      const choice = chooseOption(this.config, box.assignment);
      if (!choice.option) return null;
      return {
        code: choice.option.code,
        format: choice.option.format,
        destination: box.assignment,
        optionId: choice.option.id,
      };
    }
    return { code: box.id, format: CHECK_FORMAT, destination: null, optionId: null };
  }

  #onReassign([, boxId, routeId]) {
    if (!this.config.routes[routeId]) throw new Error(`车次 ${routeId} 不存在`);
    const box = this.#ensureBox(boxId);
    box.assignment = routeId;
    const plan = this.plan(boxId);
    this.#push({
      type: 'reassign',
      box: boxId,
      route: routeId,
      plan,
      说明: `办公室已把箱 ${boxId} 改派到 ${routeId}；出闸核对只认当前读头、已启用码表和已挂载标签，改派完成不等于可出闸`,
    });
  }

  #onWrite([, tagId, areaName]) {
    const tag = this.#tag(tagId);
    if (!tag.areaDefs.includes(areaName)) throw new Error(`标签 ${tagId} 没有可写区 ${areaName}`);
    if (tag.retired) {
      return this.#push({ type: 'refused', event: 'write', tag: tagId, area: areaName, 说明: `标签 ${tagId} 已退役，拒绝写入` });
    }
    const boxId = tag.mountedOn ?? tag.reservedFor;
    if (!boxId) {
      return this.#push({ type: 'refused', event: 'write', tag: tagId, area: areaName, 说明: `标签 ${tagId} 未挂载也未预留给任何箱件，无法确定要写的内容，已拒绝` });
    }
    const box = this.boxes.get(boxId);
    if (tag.battery < 1) {
      return this.#push({ type: 'refused', event: 'write', tag: tagId, area: areaName, 说明: `标签 ${tagId} 电量可用额度不足（剩余 ${tag.battery}），无法保证写入 ${areaName} 区，已拒绝` });
    }
    const content = this.#contentFor(areaName, box);
    if (!content) {
      return this.#push({ type: 'refused', event: 'write', tag: tagId, area: areaName, 说明: `车次 ${box.assignment} 没有任何读头能真正识别的码，取消写入 ${tagId} 的 ${areaName} 区` });
    }
    tag.battery -= 1;
    tag.areas[areaName] = { ...content, status: 'intact' };
    tag.lastWrites = [areaName];
    if (areaName === 'route') tag.display = `${box.assignment}/${content.code}`;
    this.#push({
      type: 'write',
      tag: tagId,
      area: areaName,
      code: content.code,
      format: content.format,
      batteryLeft: tag.battery,
      说明: `已写入 ${tagId} 的 ${areaName} 区：${content.code}（${content.format} 码制），剩余电量可用额度 ${tag.battery}`,
    });
  }

  #onWriteAll([, tagId]) {
    const tag = this.#tag(tagId);
    if (tag.retired) {
      return this.#push({ type: 'refused', event: 'writeAll', tag: tagId, 说明: `标签 ${tagId} 已退役，拒绝写入` });
    }
    const boxId = tag.mountedOn ?? tag.reservedFor;
    if (!boxId) {
      return this.#push({ type: 'refused', event: 'writeAll', tag: tagId, 说明: `标签 ${tagId} 未挂载也未预留给任何箱件，无法确定要写的内容，已拒绝` });
    }
    const box = this.boxes.get(boxId);
    if (tag.battery < tag.areaDefs.length) {
      return this.#push({ type: 'refused', event: 'writeAll', tag: tagId, 说明: `标签 ${tagId} 电量可用额度 ${tag.battery} 不足以写满 ${tag.areaDefs.length} 个区，已拒绝；请换用其他合成设备` });
    }
    const contents = {};
    for (const name of tag.areaDefs) {
      const content = this.#contentFor(name, box);
      if (!content) {
        return this.#push({ type: 'refused', event: 'writeAll', tag: tagId, 说明: `车次 ${box.assignment} 没有任何读头能真正识别的码，取消写入 ${tagId}` });
      }
      contents[name] = content;
    }
    for (const [name, content] of Object.entries(contents)) {
      tag.areas[name] = { ...content, status: 'intact' };
      tag.battery -= 1;
    }
    tag.lastWrites = [...tag.areaDefs];
    if (contents.route) tag.display = `${box.assignment}/${contents.route.code}`;
    this.#push({
      type: 'writeAll',
      tag: tagId,
      areas: Object.fromEntries(Object.entries(contents).map(([name, content]) => [name, content.code])),
      batteryLeft: tag.battery,
      说明: `已写满 ${tagId} 的 ${tag.areaDefs.join('、')} 区，剩余电量可用额度 ${tag.battery}`,
    });
  }

  // 一次写可以局部成功：标记最近写入的区，司机回工位复核。
  #onPartial([, tagId]) {
    const tag = this.#tag(tagId);
    const affected = [...tag.lastWrites];
    if (!affected.length) throw new Error(`标签 ${tagId} 最近没有写入，无法标记局部成功`);
    for (const name of affected) {
      if (tag.areas[name]) tag.areas[name] = { ...tag.areas[name], status: 'partial' };
    }
    tag.lastWrites = [];
    if (affected.includes('route')) tag.display = '（车次区不可靠）';
    const review = this.#review(tag, affected);
    this.#push({
      type: 'partial',
      tag: tagId,
      areas: affected,
      review,
      说明: `标签 ${tagId} 的 ${affected.join('、')} 区只写成功了一部分；司机回工位复核`,
    });
  }

  // 工位复核：保留可以补写的部分；确实不足时换标签并记录与原件的关系。
  #review(tag, affected) {
    const boxId = tag.mountedOn ?? tag.reservedFor;
    if (!boxId) return { decision: 'hold', 说明: `标签 ${tagId} 未关联箱件，暂留` };
    const box = this.boxes.get(boxId);
    const choice = chooseOption(this.config, box.assignment);
    if (!choice.option) {
      return { decision: 'hold', box: boxId, notes: choice.notes, 说明: `车次 ${box.assignment} 没有任何读头能真正识别的码，箱 ${boxId} 暂留` };
    }
    const code = {
      option: choice.option.id,
      code: choice.option.code,
      format: choice.option.format,
      identifiableAt: choice.readers,
    };
    const gateAdvice = this.gateAdvice(choice.option);
    const rewrites = affected.filter(name => tag.areas[name]?.status === 'partial');
    if (rewrites.length && tag.battery >= rewrites.length) {
      return {
        decision: 'rewrite',
        tag: tag.id,
        box: boxId,
        areas: rewrites,
        code,
        gateAdvice,
        说明: `保留原标签 ${tag.id}：补写 ${rewrites.join('、')} 区即可（电量可用额度 ${tag.battery} ≥ ${rewrites.length}）`,
      };
    }
    const spare = this.#pickSpare(tag.id);
    if (spare) {
      spare.reservedFor = boxId;
      spare.replaces = tag.id;
      tag.replacedBy = spare.id;
      const warning = spare.areaDefs.includes('check')
        ? ''
        : `；注意：${spare.id} 没有核对区，出闸无法确认实际身份，应另选设备或暂留`;
      return {
        decision: 'replace',
        tag: tag.id,
        box: boxId,
        replacement: spare.id,
        replaces: tag.id,
        code,
        gateAdvice,
        说明: `标签 ${tag.id} 电量可用额度 ${tag.battery} 不足以补写 ${rewrites.length} 个区，换用备用标签 ${spare.id}（接替 ${tag.id}，原序号 ${tag.serial}）；需写入 ${spare.areaDefs.join('、')} 区（电量 ${spare.battery} ≥ ${spare.areaDefs.length}）；换标签后出闸必须确认实际身份${warning}`,
      };
    }
    return {
      decision: 'hold',
      tag: tag.id,
      box: boxId,
      code,
      gateAdvice,
      说明: `标签 ${tag.id} 电量可用额度 ${tag.battery} 不足以补写 ${rewrites.length} 个区，且没有可用的备用标签，箱 ${boxId} 暂留`,
    };
  }

  // 读头只报告 tagId 和实际读到的字段；箱件按挂载/预留/接替链归并，不因读取新建箱件。
  #onRead([, readerId, tagId]) {
    const reader = this.config.readers[readerId];
    if (!reader) throw new Error(`读头 ${readerId} 不存在`);
    const tag = this.#tag(tagId);
    const fields = {};
    for (const name of tag.areaDefs) {
      const area = tag.areas[name];
      if (!area) {
        fields[name] = { read: false, reason: '未写入' };
      } else if (area.status !== 'intact') {
        fields[name] = { read: false, reason: '局部写入，读取不可信' };
      } else if (!reader.formats.includes(area.format)) {
        fields[name] = { read: false, reason: `读头 ${readerId} 不支持 ${area.format} 码制` };
      } else {
        const field = { read: true, code: area.code };
        if (area.optionId) {
          const result = identifiability(this.config, this.config.routes[area.optionId], readerId);
          field.destination = result.ok ? area.destination : null;
          if (!result.ok) field.note = `码已读出但无法识别去向：${result.reason}`;
        }
        fields[name] = field;
      }
    }
    const boxId = tag.mountedOn ?? tag.reservedFor ?? this.#lineageBox(tag.id);
    let gate = null;
    if (boxId) {
      const box = this.boxes.get(boxId);
      box.sightings += 1;
      gate = this.gateDecision(boxId, readerId);
    }
    const statusNote = tag.retired || (tag.detached && !tag.mountedOn) ? '（该标签已不在箱上，其上的码不作为有效去向）' : '';
    this.#push({
      type: 'read',
      reader: readerId,
      tag: tagId,
      box: boxId,
      fields,
      gate,
      说明: boxId
        ? `读头 ${readerId} 读到标签 ${tagId}，归入已有箱件 ${boxId}（同一箱被多台读头看到也只算一件）${statusNote}`
        : `读头 ${readerId} 读到标签 ${tagId}，但它未关联任何箱件，不新建箱件`,
    });
  }

  #lineageBox(tagId) {
    for (const [id, box] of this.boxes) {
      if (box.lineage.includes(tagId)) return id;
    }
    return null;
  }

  #onRemove([, tagId]) {
    const tag = this.#tag(tagId);
    if (!tag.mountedOn) throw new Error(`标签 ${tagId} 没有挂载在任何箱件上`);
    const boxId = tag.mountedOn;
    const box = this.boxes.get(boxId);
    box.mounted = null;
    tag.mountedOn = null;
    tag.detached = true;
    this.#push({
      type: 'remove',
      tag: tagId,
      box: boxId,
      说明: `已拆除标签 ${tagId}；在新标签挂载前，箱 ${boxId} 没有任何已挂载标签，办公室已提交的车次不能当作可出闸`,
    });
  }

  #onMount([, tagId, boxId]) {
    const tag = this.#tag(tagId);
    const box = this.boxes.get(boxId);
    if (!box) throw new Error(`箱 ${boxId} 不存在`);
    if (tag.retired) throw new Error(`标签 ${tagId} 已退役，不能再挂载`);
    if (tag.mountedOn) throw new Error(`标签 ${tagId} 已挂在箱 ${tag.mountedOn} 上`);
    if (box.mounted) throw new Error(`箱 ${boxId} 已挂标签 ${box.mounted}，先拆除再挂`);
    if (tag.reservedFor && tag.reservedFor !== boxId) throw new Error(`标签 ${tagId} 已预留给箱 ${tag.reservedFor}`);
    const previous = this.#mount(tag, box);
    this.#push({
      type: 'mount',
      tag: tagId,
      box: boxId,
      replaces: previous,
      说明: previous
        ? `标签 ${tagId} 已挂载到箱 ${boxId}，接替 ${previous}（原序号 ${this.#tag(previous).serial}）；${previous} 退役，新旧标签上不相容的码不同时有效，只有 ${tagId} 的码是有效去向`
        : `标签 ${tagId} 已挂载到箱 ${boxId}`,
    });
  }

  #mount(tag, box) {
    const previous = box.lineage.length ? box.lineage[box.lineage.length - 1] : null;
    if (previous) {
      const old = this.#tag(previous);
      old.retired = true;
      if (!old.replacedBy) old.replacedBy = tag.id;
      if (!tag.replaces) tag.replaces = previous;
    }
    tag.mountedOn = box.id;
    tag.reservedFor = null;
    box.mounted = tag.id;
    box.lineage.push(tag.id);
    return previous;
  }
}

// 交付入口：用合成设备跑完计划改派、实际写和拆装，给出可真正出闸的箱件。
export function runConfig(config) {
  const engine = new Engine(config);
  engine.run(config.events);
  return engine.report();
}
