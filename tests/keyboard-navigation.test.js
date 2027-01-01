'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { moveButtonFocus, switchSegment } = require('../src/renderer/src/shared/lib/keyboard.ts');

function navigation() {
  const buttons = [0, 1, 2].map(index => ({ disabled: index === 1, focus() { focused = index; } }));
  let focused = 0;
  return (key, axis = 'both', overrides = {}) => {
    let prevented = false;
    const next = moveButtonFocus({
      key, currentTarget: { querySelectorAll: () => buttons }, target: buttons[focused],
      nativeEvent: {}, preventDefault() { prevented = true; }, ...overrides
    }, 'button', axis);
    return { focused, moved: !!next, prevented };
  };
}

test('组内方向键跳过停用项，到边界时不重复激活，也不跳到下一组', () => {
  const key = navigation();
  assert.deepEqual(key('ArrowRight', 'horizontal'), { focused: 2, moved: true, prevented: true });
  assert.deepEqual(key('ArrowDown'), { focused: 2, moved: false, prevented: true });
  assert.equal(key('Home').focused, 0);
  assert.equal(key('End').focused, 2);
  assert.equal(key('ArrowUp', 'vertical').focused, 0);
});

test('键盘导航保留输入法、组合键、原生 Tab、编辑按钮及垂直列表的左右键', () => {
  const key = navigation();
  const untouched = { focused: 0, moved: false, prevented: false };
  for (const extra of [{ nativeEvent: { isComposing: true } }, { nativeEvent: { keyCode: 229 } }, { defaultPrevented: true },
    { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { target: {} }]) {
    assert.deepEqual(key('ArrowDown', 'vertical', extra), untouched);
  }
  for (const name of ['Tab', 'Enter', 'Escape', 'ArrowRight']) {
    assert.deepEqual(key(name, 'vertical'), untouched);
  }
});

test('权限网格按实际列数上下移动焦点，浏览不会执行选择', () => {
  let focused = 0;
  const buttons = [0, 0, 40, 40].map((offsetTop, index) => ({
    offsetTop, focus() { focused = index; }, click() { assert.fail('意外修改权限'); }
  }));
  const down = () => moveButtonFocus({
    key: 'ArrowDown', currentTarget: { querySelectorAll: () => buttons }, target: buttons[focused],
    nativeEvent: {}, preventDefault() {}
  }, 'button', 'grid');
  down();
  assert.equal(focused, 2);
  buttons.forEach((button, index) => { button.offsetTop = index * 40; });
  down();
  assert.equal(focused, 3);
});

test('分段控件跳过不可用项，只在焦点实际切换时触发一次操作', () => {
  const selected = [];
  let focused = 0;
  const buttons = [0, 1, 2].map(index => ({
    disabled: index === 1, focus() { focused = index; }, click() { selected.push(index); }
  }));
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowUp', 'Home', 'Home']) {
    switchSegment({
      key, currentTarget: { querySelectorAll: () => buttons }, target: buttons[focused],
      nativeEvent: {}, preventDefault() {}
    });
  }
  assert.deepEqual(selected, [2, 0]);
});
