const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('client/script.js', 'utf8');
const functionSource = source.match(/function setMetric\(element, value, label\) \{[\s\S]*?\n\}/)[0];
const calendarRenderSource = source.match(/function renderCalendarPeriodsList\(listEl, periods, activePeriodId, handlers\) \{[\s\S]*?\n\}/)[0];
function element(tag = 'div') {
  return {
    tagName: tag,
    children: [],
    textContent: '',
    dataset: {},
    className: '',
    listeners: {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type, fn) { this.listeners[type] = fn; }
  };
}
const context = { document: { createElement: element } };
vm.runInNewContext(`${functionSource}\n${calendarRenderSource}`, context);
test('usage labels remain literal text', () => {
  const target = element();
  const payload = '<img src=x onerror=alert(1)>';
  context.setMetric(target, payload, 'Usage Level');
  assert.equal(target.children[0].textContent, payload);
  assert.equal(target.children[1], ' Usage Level');
});

test('calendar period names remain literal text without HTML injection', () => {
  const list = element('ul');
  const payload = '<img src=x onerror=alert(1)>';
  context.renderCalendarPeriodsList(
    list,
    [{ id: 1, name: payload, regime: 'vacation', startDate: '2026-12-12', endDate: '2027-01-10' }],
    1,
    {}
  );
  assert.equal(list.children.length, 1);
  const li = list.children[0];
  const main = li.children[0];
  const titleRow = main.children[0];
  const nameEl = titleRow.children[0];
  assert.equal(nameEl.textContent, payload);
  assert.equal(nameEl.children.length, 0);
});
