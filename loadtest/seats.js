// Which seat does user number i (0 to 4999) want?
// The answer is the same in every run and every benchmark, so B1, B2, B3 and B4
// all see the same demand (D-30).
//
// About 60% of users want one of the 20 popular seats (ids 1 to 20).
// The rest spread over all 200 seats of event 1 (ids 1 to 200).
// 10007 is a prime number, and 7919 and 6151 are fixed "scramblers".
export function pickSeat(i) {
  const a = (i * 7919) % 10007;
  const b = (i * 6151 + 13) % 10007;
  if (a < 6004) return 1 + (b % 20);
  return 1 + (b % 200);
}