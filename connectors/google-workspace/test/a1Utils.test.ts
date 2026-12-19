import { describe, expect, it } from 'vitest';
import { updateEchoFitsWrite } from '../src/modules/sheets/a1Utils.js';

// Google sends back every value in the range it expands an update to, so the
// connector asks for them only when the values fill their own rectangle and the
// range is its start cell or exactly that rectangle.
describe('updateEchoFitsWrite', () => {
  it('fits a start cell and the exact block', () => {
    expect(updateEchoFitsWrite('Sheet1!B8', [['a', 'b'], ['c', 'd']])).toBe(true);
    expect(updateEchoFitsWrite("'Weekly Budget'!A1:B2", [['a', 'b'], ['c', '']])).toBe(true);
  });

  it('does not fit a range wider than the values, or one that is not bounded', () => {
    expect(updateEchoFitsWrite('Sheet1!A1:C2', [['a', 'b'], ['c', 'd']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!A:B', [['a', 'b']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!8:8', [['a']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1', [['a']])).toBe(false);
  });

  it('does not fit a ragged or sparse write, from a start cell or a range', () => {
    // From a start cell Google expands the write to the widest row times every
    // row: here a nine-million-cell rectangle for under ten thousand values.
    const ragged = [Array.from({ length: 1000 }, () => 'x'), ...Array.from({ length: 8999 }, () => ['x'])];
    expect(updateEchoFitsWrite('Sheet1!B8', ragged)).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!A1:ALL9000', ragged)).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [['a', 'b'], ['c']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!A1:B1', [['a', null]])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [['a', null], ['c', 'd']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [['a', , 'c']])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [[null]])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [])).toBe(false);
    expect(updateEchoFitsWrite('Sheet1!B8', [[]])).toBe(false);
  });

  it('fits a dense block from a start cell however big, since the copy is exactly the cells written', () => {
    const dense = Array.from({ length: 500 }, () => Array.from({ length: 20 }, () => 'x'));
    expect(updateEchoFitsWrite('Sheet1!B8', dense)).toBe(true);
    expect(updateEchoFitsWrite('Sheet1!B8:U507', dense)).toBe(true);
    expect(updateEchoFitsWrite('Sheet1!B8:U508', dense)).toBe(false);
  });
});
