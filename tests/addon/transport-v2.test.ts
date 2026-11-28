import { test, expect } from 'vitest';
import { Result } from 'effect';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { crc32 } from 'node:zlib';
import {
  DOWNLINK_HELPERS,
  DOWNLINK_KIND,
  UPLINK_KIND,
  FIRST,
  LAST,
  encodeFrame,
  decodeFrame,
} from '@wisp/wow-bridge/mailbox';

const require = createRequire(import.meta.url);
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = require('fengari');

function transportHarness(start = true, beforeLoad = '') {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const run = (source: string) => {
    if (lauxlib.luaL_dostring(L, to_luastring(source)) !== lua.LUA_OK) {
      throw Error(to_jsstring(lua.lua_tolstring(L, -1)));
    }
  };
  run(readFileSync('addon/tests/fixtures/transport.lua', 'utf8'));
  run(`
bit={bxor=function(a,b)return a~b end,band=function(a,b)return a&b end,rshift=function(a,b)return a>>b end}
playerGuid=nil
function UnitGUID(unit)assert(unit=='player');return playerGuid end
function GetTimePreciseSec()return now end
states={};disk={};saves=0;resets=0;stateReads=0;stateChanges=0;logs={};loadedNames={};decodeMap={}
for i=1,128 do local n=string.format('WispAI_B%03d',i);states[n]=true;disk[n]=true end
for i=1,1024 do local n=string.format('WispAI_S%04d',i);states[n]=true;disk[n]=true end
local fixtureLoad=C_AddOns.LoadAddOn
local function check(name,character)
 assert(character=='Player-Test-GUID','native state API must use the active character GUID')
 assert(states[name]~=nil,'unknown helper '..tostring(name))
end
C_AddOns.DoesAddOnExist=function(name)return states[name]~=nil end
C_AddOns.GetAddOnEnableState=function(name,character)check(name,character);stateReads=stateReads+1;return states[name]and 2 or 0 end
C_AddOns.EnableAddOn=function(name,character)check(name,character);stateChanges=stateChanges+1;states[name]=true end
C_AddOns.DisableAddOn=function(name,character)check(name,character);stateChanges=stateChanges+1;states[name]=false end
C_AddOns.ResetAddOns=function()resets=resets+1;for name,value in pairs(disk)do states[name]=value end end
C_AddOns.SaveAddOns=function()
 saves=saves+1
 for name,value in pairs(states)do disk[name]=value end
 local bytes={}
 for byte=0,95 do
  local value=0
  for position=0,7 do
   if states[string.format('WispAI_S%04d',257+byte*8+position)]then value=value+2^position end
  end
  bytes[#bytes+1]=string.char(value)
 end
 lastSavedUplink=table.concat(bytes)
end
C_AddOns.LoadAddOn=function(name)
 assert(states[name],'bulk helper must be enabled while loading')
 loadedNames[#loadedNames+1]=name
 return fixtureLoad(name)
end
C_EncodingUtil.DeserializeJSON=function(text)
 assert(decodeMap[text]~=nil,'only the supplied checked notification JSON can be decoded')
 return {r=decodeMap[text]}
end
ns.Core.Log=function(text)logs[#logs+1]=tostring(text)end
`);
  run(beforeLoad);
  for (const name of ['Namespace.lua', 'Shared/Numbers.lua', 'Transport/Transport.lua']) {
    run(
      `assert(load(${JSON.stringify(readFileSync('addon/WispAI/' + name, 'utf8'))}))('WispAI',ns)`,
    );
  }
  const activate = () =>
    run(
      "playerGuid='Player-Test-GUID';ns.Transport.StartTransport();assert(ns.transportStats.version==2)",
    );
  if (start) {
    activate();
  }
  return {
    run,
    activate,
    control: (revision: number, generation = 0xfedcba98, mutate?: (frame: Buffer) => void) => {
      const payload = JSON.stringify({ r: revision });
      const frame = Result.getOrThrow(
        encodeFrame({
          kind: DOWNLINK_KIND,
          flags: FIRST | LAST,
          generation,
          sequence: revision & 65535,
          payload: Buffer.from(payload),
        }),
      );
      mutate?.(frame);
      run(
        `decodeMap[${JSON.stringify(payload)}]=${revision};` +
          DOWNLINK_HELPERS.map(
            (name, index) =>
              `disk['${name}']=${Boolean(frame.readUInt8(index >> 3) & (1 << (index % 8)))}`,
          ).join(';'),
      );
    },
    saved: () => {
      lua.lua_getglobal(L, to_luastring('lastSavedUplink'));
      const result = Buffer.from(lua.lua_tolstring(L, -1));
      lua.lua_pop(L, 1);
      return result;
    },
  };
}

test('cold login queues only v2 before the player GUID becomes available', () => {
  const h = transportHarness(false);
  h.run("assert(ns.transportStats.version==2);ns.Transport.Send({type='hello'})");
  h.activate();
  h.run(
    'now=.04;timers[.04]();assert(saves==1 and #logs==0);assert(packets[#packets].transportVersion==2)',
  );
  const frame = decodeFrame(h.saved());
  expect(frame?.kind).toBe(UPLINK_KIND);
  expect(frame?.payload.toString()).toBe('{}');
});

test.each([
  ['bit operations', 'bit=nil', 'bit.bxor'],
  ['native reset', 'C_AddOns.ResetAddOns=nil', 'C_AddOns.ResetAddOns'],
  ['native state reads', 'C_AddOns.GetAddOnEnableState=nil', 'C_AddOns.GetAddOnEnableState'],
  ['JSON decoding', 'C_EncodingUtil.DeserializeJSON=nil', 'C_EncodingUtil.DeserializeJSON'],
  ['JSON utilities', 'C_EncodingUtil=nil', 'C_EncodingUtil.SerializeJSON'],
  ['player identity API', 'UnitGUID=nil', 'UnitGUID'],
])('missing %s fails once without legacy frames or transport tickers', (_, setup, expected) => {
  const h = transportHarness(false, setup);
  h.run(`
assert(ns.Transport.StartTransport()==false)
assert(ns.Transport.StartTransport()==false)
assert(ns.Transport.Send({type='hello'})==false)
assert(#logs==1 and logs[1]:find(${JSON.stringify(expected)},1,true))
assert(next(timers)==nil and saves==0 and resets==0 and loads==0)
assert(#packets==0 and ns.transportStats.version==2)
`);
});

test('an unavailable character GUID fails once and a later start uses queued v2 only', () => {
  const h = transportHarness(false);
  h.run(`
ns.Transport.Send({type='hello'})
assert(ns.Transport.StartTransport()==false and ns.Transport.StartTransport()==false)
assert(#logs==1 and logs[1]:find('GUID',1,true))
assert(next(timers)==nil and saves==0 and resets==0 and loads==0)
`);
  h.activate();
  h.run('now=.04;timers[.04]();assert(saves==1 and ns.transportStats.error==nil)');
  expect(decodeFrame(h.saved())?.kind).toBe(UPLINK_KIND);
});

test('a start that waits for the character GUID retries on its own', () => {
  const h = transportHarness(false);
  h.run(`
ns.Transport.Send({type='hello'})
assert(ns.Transport.StartTransport()==false and ns.Transport.StartTransport()==false)
assert(#delayed==1 and delayed[1].seconds==1,'one pending retry at a time')
local retry=table.remove(delayed,1)
retry.fn()
assert(#delayed==1 and next(timers)==nil,'still waiting reschedules the retry')
playerGuid='Player-Test-GUID'
table.remove(delayed,1).fn()
assert(#delayed==0 and timers[.04],'the retry starts the transport')
now=.04;timers[.04]();assert(saves==1 and ns.transportStats.error==nil and #logs==1)
`);
  expect(decodeFrame(h.saved())?.kind).toBe(UPLINK_KIND);
});

test('missing helper files require desktop setup even before the character is ready', () => {
  const h = transportHarness(false);
  h.run(`
states['WispAI_S1024']=nil
assert(not ns.Transport.StartTransport() and ns.Transport.needsDesktopSetup)
assert(next(timers)==nil)
states['WispAI_S1024']=false
assert(not ns.Transport.StartTransport() and not ns.Transport.needsDesktopSetup)
`);
  h.activate();
  h.run('assert(timers[.04] and not ns.Transport.needsDesktopSetup)');
});

test('missing, corrupt, zero-generation and noncanonical readiness consume no bulk channels', () => {
  const h = transportHarness();
  h.run("ns.Transport.Send({type='hello'});timers[.04]()");
  h.run('for i=1,100 do now=now+.1;timers[.1]()end;assert(loads==0 and resets>50 and #logs==0)');
  h.control(1, 17, (frame) => {
    frame.writeUInt8(frame.readUInt8(15) ^ 1, 15);
  });
  h.run('now=now+1;timers[.1]();assert(loads==0)');
  h.control(1, 17, (frame) => {
    frame.writeUInt32BE(0, 4);
    frame.writeUInt32BE(crc32(frame.subarray(0, 44)), 44);
  });
  h.run('now=now+1;timers[.1]();assert(loads==0)');
  h.control(1, 17, (frame) => {
    frame[43] = 1;
    frame.writeUInt32BE(crc32(frame.subarray(0, 44)), 44);
  });
  h.run('now=now+1;timers[.1]();assert(loads==0 and #logs==0)');
});

test('new checked revisions load once and repeated readiness never burns unchanged slots', () => {
  const h = transportHarness();
  h.run("ns.Transport.Send({type='hello'});timers[.04]()");
  h.control(1);
  h.run("nextRev=1;now=1;timers[.1]();assert(loads==1 and ns.rev==1);ns.chats[1].status='working'");
  h.run('for i=1,100 do now=now+.1;timers[.1]()end;assert(loads==1 and ns.slot==2)');
  h.control(2);
  h.run(
    'nextRev=2;now=now+1;timers[.1]();assert(loads==2 and ns.rev==2 and ns.slot==3 and #logs==0)',
  );
});

test('an idle connected addon reads the reply to its periodic hello from a restarted host', () => {
  const h = transportHarness();
  // A long-running session: its startup hello already went out.
  h.run(
    "ns.Transport.Send({type='hello'});timers[.04]();ns.Transport.Acknowledge({1});ns.connected=true;ns.rev=40",
  );
  // A restarted host publishes a new generation while the addon is idle.
  h.control(50, 0x13572468);
  h.run('nextRev=50;for i=1,50 do now=now+.1;timers[.1]()end;assert(loads==0 and ns.rev==40)');
  h.run('timers[60]();for i=1,10 do now=now+.04;timers[.04]()end');
  // Saving the hello rewrites the game's stale downlink bits; the host repairs its control.
  h.control(50, 0x13572468);
  h.run(`
for i=1,20 do now=now+.1;timers[.1]()end
assert(loads==1 and ns.rev==50,'the heartbeat opens a read window for the new host state')
`);
  h.run(
    'for i=1,200 do now=now+.1;timers[.1]()end;assert(loads==1,"the window closes and idle reads stop")',
  );
});

test('a bulk helper overlapping the uplink preserves its disabled state and uses an explicit character', () => {
  const h = transportHarness();
  h.run("ns.Transport.Send({type='hello'});timers[.04]()");
  h.run('ns.slot=257;states.WispAI_S0257=false;disk.WispAI_S0257=false');
  h.control(1);
  h.run(
    "nextRev=1;now=1;timers[.1]();assert(loads==1 and loadedNames[1]=='WispAI_S0257');assert(states.WispAI_S0257==false and disk.WispAI_S0257==false and #logs==0)",
  );
});

test('addon settings pause both writes and reset reads without discarding user edits', () => {
  const h = transportHarness();
  h.control(1);
  h.run(`
ns.Transport.Send({type='poll'})
AddonList={IsShown=function()return true end}
states.WispAI_S0257=false
now=1;timers[.04]();timers[.1]()
assert(saves==0 and resets==0 and loads==0 and states.WispAI_S0257==false)
AddonList=nil
timers[.04]()
assert(saves==1 and #logs==0)
`);
  expect(decodeFrame(h.saved())?.kind).toBe(UPLINK_KIND);
});

test('reset invalidates cached uplink bits so a following publication remains CRC-valid', () => {
  const h = transportHarness();
  h.run(
    "ns.connected=true;ns.chats[1].status='working';ns.Transport.Send({type='poll'});now=.04;timers[.04]();assert(states.WispAI_S0257==true)",
  );
  expect(decodeFrame(h.saved())?.kind).toBe(UPLINK_KIND);
  h.run(`
disk.WispAI_S0257=false
now=.2;timers[.1]()
assert(resets==2 and states.WispAI_S0257==false)
ns.Transport.Send({type='poll'})
now=.24;timers[.04]()
assert(states.WispAI_S0257==true and #logs==0)
`);
  const frame = decodeFrame(h.saved());
  expect(frame?.kind).toBe(UPLINK_KIND);
  expect(frame?.payload.toString()).toBe('{}');
});

test('flat W2 publication reads each full-frame carrier once and reuses its native state cache', () => {
  const h = transportHarness();
  h.run(`
ns.Transport.Send({type='poll'})
now=.04;timers[.04]()
assert(stateReads==1152 and saves==1,'one startup downlink baseline precedes the first full-frame publication')
assert(stateChanges>0 and stateChanges<768)
firstChanges=stateChanges
for i=1,128 do assert(states[string.format('WispAI_B%03d',i)],'uplink must never write the downlink B lane')end
ns.Transport.Send({type='poll'})
now=.08;timers[.04]()
assert(stateReads==1152 and saves==2,'cached publication needs one save and no additional native state reads')
assert(stateChanges>firstChanges and stateChanges-firstChanges<128,'only changed wire sequence and CRC bits need native mutations')
assert(#logs==0)
`);
  expect(decodeFrame(h.saved())?.kind).toBe(UPLINK_KIND);
});

test('a retired host generation cannot consume a slot during the new host session', () => {
  const h = transportHarness();
  h.run("ns.Transport.Send({type='hello'});timers[.04]()");
  h.control(1, 100);
  h.run("nextRev=1;now=1;timers[.1]();ns.chats[1].status='working';assert(loads==1)");
  h.control(2, 101);
  h.run('nextRev=2;now=2;timers[.1]();assert(loads==2)');
  h.control(3, 100);
  h.run('nextRev=3;now=3;timers[.1]();assert(loads==2 and ns.rev==2 and #logs==0)');
});

test('a retried background packet renews hello without taking the bridge from another window', () => {
  const h = transportHarness();
  h.run(`
C_EncodingUtil.SerializeJSON=function(packet)
 packets[#packets+1]=packet
 return packet.type
end
ns.Transport.Send({type='routine_tick',data={}})
ns.Transport.Send({type='quest_sync',data={}})
now=.04;timers[.04]();now=.08;timers[.04]()
local before=#packets
now=6;timers[2]()
local hello=packets[before+1]
assert(hello.type=='hello' and hello.heartbeat==true)
assert(hello.takeover==nil,'routine ticks and quest syncs never take the bridge')
`);
});

test('an unacknowledged request renews hello with fresh context before retrying its application identity', () => {
  const h = transportHarness();
  h.run(`
C_EncodingUtil.SerializeJSON=function(packet)
 packets[#packets+1]=packet
 return packet.type
end
ns.Transport.Send({type='say',chat='chat',messageId='retry-me',text='hello'})
now=.04;timers[.04]()
ns.characterAcknowledged=7;ns.questAcknowledged=9;captures=0
ns.Character.CaptureTurn=function()
 assert(ns.characterAcknowledged==0 and ns.questAcknowledged==0)
 captures=captures+1
 return {characterRevision=12,questRevision=13}
end
now=6;timers[2]()
assert(captures==1 and #packets==3)
assert(packets[2].type=='hello' and packets[2].heartbeat==true)
assert(packets[2].takeover==true,'a retried player message may take the bridge from another game window')
assert(packets[2].context.characterRevision==12 and packets[2].context.questRevision==13)
assert(packets[3].type=='say' and packets[3].seq==packets[1].seq)
assert(packets[3].messageId=='retry-me' and packets[3].session==packets[1].session)
`);
  const original = decodeFrame(h.saved())!;
  expect(original.payload.toString()).toBe('say');
  h.run('now=6.04;timers[.04]();assert(#logs==0)');
  const handshake = decodeFrame(h.saved())!;
  expect(handshake.payload.toString()).toBe('hello');
  h.run('now=6.08;timers[.04]();assert(#logs==0)');
  expect(decodeFrame(h.saved())!.payload.toString()).toBe('hello');
  // The retry waits for the read window after the handshake.
  h.run('now=6.34;timers[.04]();assert(#logs==0)');
  const retry = decodeFrame(h.saved())!;
  expect(retry.payload.toString()).toBe('say');
  expect(retry.sequence).not.toBe(original.sequence);
  expect(handshake.sequence).not.toBe(retry.sequence);
});

test('a message unacknowledged for 20 seconds warns once, records diagnostics and clears on acknowledgement', () => {
  const h = transportHarness();
  h.run(`
ns.db={};refreshes=0
ns.UI.Refresh=function()refreshes=refreshes+1 end
ns.LocaleText=function(key)return key end
ns.Transport.Send({type='say',chat='chat',messageId='stuck',text='hello'})
now=19;timers[2]()
assert(not ns.deliveryStalled and #logs==0,'a slow delivery is not reported early')
now=21;timers[2]()
assert(ns.deliveryStalled==true and refreshes==1)
assert(#logs==1 and logs[1]=='notice.deliveryStalled')
local diagnostics=ns.db.transportDiagnostics
assert(diagnostics.ageSeconds==21 and diagnostics.awaiting>=1 and diagnostics.session==ns.session)
now=40;timers[2]()
assert(#logs==1 and refreshes==1,'the warning and refresh are not repeated while stalled')
`);
  h.run(`
local ids={}
for id=1,20 do ids[#ids+1]=id end
ns.Transport.Acknowledge(ids)
now=42;timers[2]()
assert(ns.deliveryStalled==false and refreshes==2)
ns.Transport.Send({type='say',chat='chat',messageId='stuck-again',text='hello'})
now=70;timers[2]()
assert(ns.deliveryStalled==true and #logs==1,'the chat notice appears once per UI session')
`);
});

test('open addon settings pause the stall timeout and give a full window after they close', () => {
  const h = transportHarness();
  h.run(`
ns.db={}
ns.LocaleText=function(key)return key end
ns.Transport.Send({type='say',chat='chat',messageId='paused',text='hello'})
local shown=true
AddonList={IsShown=function()return shown end}
now=10;timers[2]()
now=30;timers[2]()
assert(not ns.deliveryStalled and #logs==0,'an intentional settings pause is not a stall')
shown=false
now=49;timers[2]()
assert(not ns.deliveryStalled,'closing settings restarts the delivery allowance')
now=51;timers[2]()
assert(ns.deliveryStalled==true and #logs==1)
`);
});

test('consuming the last bulk helper marks exhaustion and subsequent envelopes clamp the advertised cursor', () => {
  const h = transportHarness();
  h.run("ns.Transport.Send({type='hello'});timers[.04]()");
  h.run(`
ns.slot=1024
states.WispAI_S1024=false;disk.WispAI_S1024=false
refreshes=0
ns.UI.Refresh=function()refreshes=refreshes+1 end
`);
  h.control(1);
  h.run(`
nextRev=1;now=1;timers[.1]()
assert(loads==1 and loadedNames[1]=='WispAI_S1024')
assert(ns.slot==1025 and ns.exhausted==true and refreshes>=1)
assert(states.WispAI_S1024==false and disk.WispAI_S1024==false)
ns.Transport.Send({type='poll'})
assert(packets[#packets].nextSlot==1024,'cursor must remain within the packet schema, not expose 1025')
assert(#logs==0)
`);
});

const retryHelpers = `
ns.LocaleText=function(key)return key end
ns.db={}
C_EncodingUtil.SerializeJSON=function(packet)
 packets[#packets+1]={type=packet.type,messageId=packet.messageId,takeover=packet.takeover,context=packet.context,at=now}
 packet.log=true
 return packet.type
end
local sent={}
local send=ns.Transport.Send
ns.Transport.Send=function(packet) sent[#sent+1]=packet; return send(packet) end
function drain()
 for _=1,200 do
  local busy=false
  for _,packet in ipairs(sent) do if packet.queued then busy=true end end
  if not busy then return end
  now=now+.04;timers[.04]()
 end
 error('the queue did not drain')
end
function times(kind)
 local result={}
 for _,packet in ipairs(packets) do
  if packet.type==kind or packet.messageId==kind then result[#result+1]=packet.at end
 end
 return result
end
`;

test('a bridge that is still answering gets retries with growing gaps and no renewed hello', () => {
  const h = transportHarness();
  h.run(`${retryHelpers}
ns.Transport.Send({type='say',chat='chat',messageId='lost',text='hello'})
drain()
for tick=1,40 do
 now=tick*2
 ns.Transport.Acknowledge({})
 timers[2]()
 drain()
end
assert(#times('hello')==0,'a bridge that sends snapshots knows this session')
local at=times('lost')
assert(#at==5,'retries back off instead of repeating every five seconds: '..#at)
for index=3,#at do
 assert(at[index]-at[index-1]>at[index-1]-at[index-2],'each gap grows')
end
assert(at[#at]-at[#at-1]>=30 and at[#at]-at[#at-1]<=34,'the gap stops growing at 30 seconds')
`);
});

test('a silent bridge gets one renewed hello at a time, with every unacknowledged packet behind it', () => {
  const h = transportHarness();
  h.run(`${retryHelpers}
ns.Transport.Send({type='say',chat='chat',messageId='m',text='hello'})
ns.Transport.Send({type='quest_sync',data={}})
drain()
for tick=1,20 do
 now=tick*2
 timers[2]()
 drain()
end
local hellos=times('hello')
assert(#hellos==4,'one renewal every ten seconds while silent: '..#hellos)
for index=2,#hellos do assert(hellos[index]-hellos[index-1]>=10) end
assert(#times('m')==5 and #times('quest_sync')==5,'each renewal retries every packet')
assert(packets[3].type=='hello' and packets[3].takeover==true)
-- Heard from again: retries go back to backing off without a hello.
ns.Transport.Acknowledge({})
local before=#hellos
for tick=21,30 do now=tick*2;ns.Transport.Acknowledge({});timers[2]();drain() end
assert(#times('hello')==before)
`);
});

test('a hello waiting in the queue is never queued a second time', () => {
  const h = transportHarness();
  h.run(`${retryHelpers}
ns.Transport.Send({type='say',chat='chat',messageId='m',text='hello'})
drain()
AddonList={IsShown=function()return true end}
now=6;timers[2]()
assert(#times('hello')==1)
timers[60]()
now=20;timers[2]()
assert(#times('hello')==1,'neither the heartbeat nor a renewal adds another hello')
AddonList=nil
drain()
now=40;timers[2]();drain()
assert(#times('hello')==2,'once sent, a later renewal may follow')
`);
});
