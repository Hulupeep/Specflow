const { auditProvenance } = require('../../scripts/provenance-gate.cjs')
const real = {claim:'Saved a row', source:'seeded Postgres', verification:'read back stored row'}
const audit = evidence => auditProvenance({result:'pass', source_provenance:[real,{...real,...evidence}]})
test.each([
  {source:'mock_supabase'},
  {source:'mockDatabaseClient'},
  {verification:'db_stub.returnedSuccess'},
  {source:{kind:'mock', target:'database'}},
  {verification:[{kind:'fixture'}]},
  {claim:'Saved a database record using a mocked backend',source:'application',verification:'success'},
  {verification:'   '},
  {source:'in_memory_store'},
])('rejects simulated or malformed write evidence %j', evidence=>{
  const result=audit(evidence)
  expect(result.ok).toBe(false)
  expect(result.violations.some(v=>v.includes('source_provenance[1]'))).toBe(true)
})
test('real readback declaration remains unverified',()=>{
  expect(audit(real)).toMatchObject({ok:true,behaviour:'unverified'})
})
test('an unrelated fixture declaration does not certify the write or disqualify an unrelated row',()=>{
  expect(audit({claim:'parsed local file',source:'fixture.json', verification:'checked keys'}))
    .toMatchObject({ok:true,behaviour:'unverified'})
})
