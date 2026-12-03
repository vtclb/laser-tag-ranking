import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { currentSeasonDisplayPlayer } from '../v2/core/seasonPresentation.js';
import { buildPlayerCareer, getPlayerSeasonLogs } from '../v2/core/dataHub.js';

test('unplayed public profile uses placeholders without mutating numeric state', () => {
  const player={nickname:'A',points:0,matches:0,mvpTotal:0,delta:0,place:1,rankLetter:'F'};
  const display=currentSeasonDisplayPlayer(player);
  assert.equal(display.points,null);assert.equal(display.delta,null);assert.equal(display.place,null);
  assert.equal(player.points,0);assert.equal(player.place,1);
  assert.equal(currentSeasonDisplayPlayer({...player,matches:1}).points,0);
  assert.equal(currentSeasonDisplayPlayer({...player,points:800}).points,800);
  assert.equal(currentSeasonDisplayPlayer({...player,points:800,rankLetter:'B'}).rankLetter,'B');
});

test('autumn profile and logs use frozen archive, league scope, and correct starting points', async () => {
  const original=globalThis.fetch;
  globalThis.fetch=async url=>{
    const parsed=new URL(String(url));
    if(parsed.pathname.includes('/data/seasons/')) {
      try {return new Response(await fs.readFile(new URL('../v2/data/seasons/'+parsed.pathname.split('/').at(-1),import.meta.url),'utf8'),{status:200});}
      catch {return new Response('',{status:404});}
    }
    throw Error('No live network in rollover regression');
  };
  try {
    const archive=JSON.parse(await fs.readFile(new URL('../v2/data/seasons/autumn_2026.json',import.meta.url),'utf8'));
    const top10=archive.leagues.sundaygames.table.filter(p=>p.games>0).slice(0,10);
    for(const player of top10) {
      const career=await buildPlayerCareer(player.nick,{league:'sundaygames'});
      const autumn=career.seasons.find(s=>s.seasonId==='autumn_2026');
      assert.equal(autumn.matches,player.games,player.nick);
      assert.equal(autumn.ratingEnd,player.points,player.nick);
      assert.equal(autumn.mvpTotal,player.mvpTotal,player.nick);
      assert.equal(autumn.rounds,player.battles,player.nick);
      assert.equal(career.allTime.matches,career.seasons.reduce((n,s)=>n+(s.matches||0),0));
    }
    const logs=await getPlayerSeasonLogs({nick:'Wolfie',league:'sundaygames',seasonId:'autumn_2026'});
    assert.equal(logs.metrics.matchesCount,175);
    assert.equal(logs.metrics.seasonGain,559);
    assert.equal(logs.groups.reduce((n,g)=>n+g.entries.length,0),175);
    assert.ok(logs.groups.every(g=>g.pointsVerified===false));
    const inactive=archive.leagues.sundaygames.table.find(p=>p.inactive);
    const profile=await buildPlayerCareer(inactive.nick,{league:'sundaygames'});
    assert.ok(!profile?.seasons.some(s=>s.seasonId==='autumn_2026'));
  } finally {globalThis.fetch=original;}
});
