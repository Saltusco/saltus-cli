import { it, expect } from "vitest";
import path from "node:path";
import { run } from "../src/cli.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox, initRepo, commit } from "./helpers/fixture.js";

it.each([[true,true],[true,false],[false,false]])("terminal Wrapped signup with valid code = %s and tracking = %s", async (valid, track) => {
  const box = createSandbox();
  const email="demo@example.com";
  const share="https://product.saltusco.com/wrapped/AbCdEfGhIjKlMnOpQrStUv";
  const api=await startFakeApi({
    "POST /api/v1/signup":{status:200,body:{message:"Sent"}},
    "POST /api/v1/signup-confirm":{status:valid?200:400,body:valid?{access_token:"testjwt"}:{}},
    "POST /api/v1/cli/device/start":{status:200,body:{device_code:"dev",user_code:"WDJB-MJHT"}},
    "POST /api/v1/cli/device/approve":{status:200,body:{status:"approved"}},
    "POST /api/v1/cli/device/poll":{status:200,body:{status:"approved",account_id:"demo-user",key:["slt","cli","sample"].join("_")}},
    "GET /api/v1/cli/emails":{status:200,body:{emails:[{email,verified:true}]}},
    "POST /api/v1/cli/repos":{status:200,body:{}},
    "POST /api/v1/cli/commits":{status:200,body:{accepted:1,duplicates:0,rejected:[]}},
    "GET /api/v1/cli/me":{status:200,body:{username:"demo",plan:"free"}},
    "POST /api/v1/cli/wrapped":{status:200,body:{share_url:share,created:true}},
  });
  try {
    const repo=initRepo(path.join(box.root,"code","test"));
    commit(repo,{email,date:"2026-03-05T12:00:00Z",message:"demo",files:{"index.ts":"hello"}});
    const lines:string[]=[];
    const answers=["","1",email,"Demo User","demo","testonlysecret","y","123456","y","n",track?"y":"n"];
    const code=await run(["wrapped",path.join(box.root,"code"),"--email",email],{
      interactive:true,out:s=>lines.push(s),err:s=>lines.push(s)
    },{testApiBaseUrl:api.url,configDir:path.join(box.root,"config"),sleep:async()=>undefined,
      ask:async q=>{lines.push(q);return answers.shift()??"";},
      now:()=>Date.UTC(2026,11,17),runCommand:async()=>({code:1,stdout:"",stderr:"preview"}),
      openUrl:async()=>{throw Error("Unexpected browser opening");}});
    expect(code,lines.join(" ")).toBe(valid?0:1);
    expect(lines.join(" ")).not.toMatch(/testonlysecret|123456|testjwt/);
    expect(api.requests.filter(r=>r.path.endsWith("/wrapped")&&r.method==="POST")).toHaveLength(valid?1:0);
    if(valid) {
      expect(lines.join(" ")).toContain(share);
      expect(lines.filter(l=>l.startsWith("Start tracking"))).toHaveLength(1);
      expect(api.requests.filter(r=>r.path.endsWith("/repos") && r.method==="POST")).toHaveLength(track?1:0);
      expect(api.requests.filter(r=>r.path.endsWith("/commits"))).toHaveLength(track?1:0);
      expect(api.requests.find(r=>r.path.endsWith("/approve"))?.headers.authorization).toBe("Bearer testjwt");
    } else expect(api.requests.some(r=>r.path.includes("/device/"))).toBe(false);
  } finally {await api.close();box.cleanup();}
},30000);
