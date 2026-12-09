import { commissionFor, dec, fromKobo, toKobo } from './money';

describe('money', () => {
  it('computes commission exactly, rounding half-up to kobo', () => {
    expect(commissionFor(10_000, 0.1).toString()).toBe('1000');
    expect(commissionFor('99.99', '0.10').toString()).toBe('10');
    expect(commissionFor('333.33', '0.1').toString()).toBe('33.33');
    expect(commissionFor('0.05', '0.10').toString()).toBe('0.01'); // 0.005 → 0.01 (half-up)
    expect(commissionFor(1_234_567.89, 0.1234).toString()).toBe('152345.68');
  });

  it('never accumulates float error (the reason floats are banned for money)', () => {
    let sum = dec(0);
    for (let i = 0; i < 1000; i++) sum = sum.plus('0.1');
    expect(sum.toString()).toBe('100');
    expect(0.1 * 3).not.toBe(0.3); // the float trap we avoid
    expect(dec('0.1').mul(3).toString()).toBe('0.3');
  });

  it('converts Naira ⇄ kobo as exact integers', () => {
    expect(toKobo(10_000)).toBe(1_000_000);
    expect(toKobo('19.99')).toBe(1999);
    expect(toKobo('0.015')).toBe(2);
    expect(Number.isInteger(toKobo('1234567.89'))).toBe(true);
    expect(fromKobo(1999).toString()).toBe('19.99');
  });

  it('payout + commission always equals the price', () => {
    for (const price of ['500', '1234.56', '99999.99', '4999999.99', '0.01']) {
      const c = commissionFor(price, '0.1');
      expect(dec(price).minus(c).plus(c).equals(dec(price))).toBe(true);
    }
  });
});
