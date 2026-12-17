// Independent, read-only reconciliation. No inference and no retries.
const fs = require('node:fs');
const endpoint = 'https://openrouter.ai/api/v1';

function reconcile(row, record, catalogue, unique) {
  const match = catalogue.find(model => model.id === row.requested_model);
  const knownModels = [row.requested_model, match?.canonical_slug + ':free'];
  const valid = record && unique && record.id === row.provider_response_id && match &&
    row.oracle === true && row.status === 'gate_rerun_required' &&
    row.effective_model === row.requested_model && row.requested_endpoint === endpoint &&
    knownModels.includes(record.model) && record.cancelled === false && record.finish_reason === 'stop' &&
    typeof record.provider_name === 'string' && record.provider_name.length > 0 &&
    record.total_cost === 0 && Number.isSafeInteger(row.input_tokens) && Number.isSafeInteger(row.output_tokens) &&
    row.input_tokens === record.native_tokens_prompt && row.output_tokens === record.native_tokens_completion;
  return {task:row.task, response_id:row.provider_response_id, matched:!!valid,
    effective_provider:record?.provider_name ?? null, effective_model:record?.model ?? null,
    verified_execution_endpoint:valid ? endpoint : null, cost_usd:record?.total_cost ?? null,
    input_tokens:record?.native_tokens_prompt ?? null, output_tokens:record?.native_tokens_completion ?? null};
}

async function verify(file) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw Error('OpenRouter read access required');
  const get = async (suffix, headers) => {
    const response = await fetch(endpoint + suffix, {headers,redirect:'error',signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error('OpenRouter receipt read returned HTTP ' + response.status);
    return (await response.json()).data;
  };
  const catalogue = await get('/models');
  const rows = JSON.parse(fs.readFileSync(file,'utf8')).filter(row => row.provider === 'openrouter');
  const result = [];
  for (const row of rows) {
    const id = row.provider_response_id;
    const record = /^gen-[a-zA-Z0-9-]+$/.test(id || '') ? await get('/generation?id='+encodeURIComponent(id),
      {Authorization:'Bearer '+key}) : null;
    result.push(reconcile(row,record,catalogue,rows.filter(other => other.provider_response_id === id).length === 1));
  }
  return result;
}

module.exports = {reconcile,verify};
if (require.main === module) verify(process.argv[2]).then(rows => {
  console.log(JSON.stringify(rows,null,2));
  process.exitCode = rows.length && rows.every(row => row.matched) ? 0 : 1;
}).catch(e => {console.error(e.message);process.exitCode=2;});
