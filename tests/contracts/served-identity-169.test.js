const {identity}=require('../../scripts/managed-codex.cjs')
const requested='gpt-6.3-astra'
const ok={type:'turn.completed',effective_model:requested}
test.each([
  ['advertisement', [{type:'thread.started',model:requested},{type:'turn.completed'}]],
  ['setup only', [{type:'system',subtype:'init',model:requested}]],
  ['nested fallback', [{type:'response.completed',response:{model:requested,fallback_reason:'quota'}}]],
  ['failed response', [ok,{type:'response.failed'}]],
  ['conflicting terminal model', [ok,{type:'response.completed',response:{model:'gpt-6.2-sol'}}]],
  ['missing identity in second turn', [ok,{type:'turn.completed'}]],
  ['nonterminal actual model', [{type:'turn.started',actual_model:requested}]],
])('reject %s as served identity',(_,events)=>{
  expect(()=>identity(events,requested)).toThrow(/identity/)
})
test('completed matching response before a usage-only turn is admissible',()=>{
  expect(identity([{type:'response.completed',response:{model:requested}},{type:'turn.completed'}],requested)).toBe(requested)
})
