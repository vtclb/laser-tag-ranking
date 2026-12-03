// Presentation only: canonical records retain numeric zeros for calculations.
export function currentSeasonDisplayPlayer(player) {
  if (!player) return null;
  if (player.isSeasonActive || Number(player.matches) > 0 || Number(player.battles) > 0) return player;
  const display = { ...player, place: null, winRate: null };
  for (const key of ['matches', 'battles', 'wins', 'losses', 'draws', 'mvp1', 'mvp2', 'mvp3', 'mvpTotal', 'delta']) display[key] = null;
  if (Number(player.points) === 0) {
    display.points = null;
    display.rankLetter = '';
  }
  return display;
}
