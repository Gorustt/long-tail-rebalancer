// E06b lab-only coverage gate. Capability requirements come from a validated plan,
// never from arbitrary tool names or model prose. This is not semantic entailment.
const kinds=new Set(['snapshot','spot','history','risk','flow','change','exit_sample']);
export function evidenceGate({asset,required,maxSteps=4}){
 if(typeof asset!=='string'||!asset.trim()||!Array.isArray(required)||!required.length||
    required.some(k=>!kinds.has(k))||new Set(required).size!==required.length||
    !Number.isInteger(maxSteps)||maxSteps<2||maxSteps>4)throw Error('invalid_plan');
 const needed=[...required], outcomes=new Map();let verified=false;
 const checkAsset=a=>{if(a!==asset)throw Error('identity_mismatch');};
 return {
  resolve(a){checkAsset(a);if(verified)throw Error('duplicate_resolution');verified=true;},
  record(a,kind,status){
   checkAsset(a);if(!verified||!needed.includes(kind)||outcomes.has(kind)||
      !['verified','unavailable'].includes(status))throw Error('invalid_evidence_transition');
   outcomes.set(kind,status);
  },
  next(step){
   if(!Number.isInteger(step)||step<0||step>=maxSteps)return {action:'fallback'};
   const pending=needed.filter(k=>!outcomes.has(k));
   if(!verified||pending.length){
    if(step===maxSteps-1)return {action:'fallback'};
    return !verified?{action:'resolve'}:{action:'research',kind:pending[0]};
   }
   return {action:'synthesize'};
  },
  receipt(){
   const missing=needed.filter(k=>!outcomes.has(k));
   const unavailable=needed.filter(k=>outcomes.get(k)==='unavailable');
   const evidence=needed.filter(k=>outcomes.get(k)==='verified');
   const status=!verified||missing.length?'incomplete':!evidence.length?'unavailable':unavailable.length?'partial':'complete';
   return {status,verified,missing,unavailable,evidence};
  }
 };
}
