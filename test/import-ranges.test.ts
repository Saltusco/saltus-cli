import {it,expect} from "vitest";
import path from "node:path";
import { run } from "../src/cli.js";
import { CredentialStore } from "../src/auth/store.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import {createSandbox,initRepo,commit,git} from "./helpers/fixture.js";

it("imports only the chosen history through today using the folder name", async()=>{
  const box=createSandbox();
  const email="demo@example.com";
  const key=["slt","cli","sample"].join("_");
  const api=await startFakeApi({
    "GET /api/v1/cli/me":{status:200,body:{username:"demo",email,plan:"pro"}},
    "POST /api/v1/cli/repos":req=>({status:200,body:req.body}),
    "GET /api/v1/cli/emails":{status:200,body:{emails:[{email,verified:true,source:"account"}]}},
    "POST /api/v1/cli/commits":req=>({status:200,body:{accepted:(req.body as {commits:unknown[]}).commits.length,duplicates:0,rejected:[]}}),
  });
  try{
    const root=path.join(box.root,"repositories");
    const repo=initRepo(path.join(root,"sample"));
    git(repo,["config","user.email",email]);
    const now=Date.parse("2026-12-01T12:00:00Z");
    const ages=[365,364,90,89,30,29,1,0];
    for(const age of ages) commit(repo,{email,date:new Date(now-age*86400000).toISOString(),message:"test "+age});
    for(const [choice,days] of [["1",30],["2",90],["3",365],["4",1],["",365]] as const){
      const configDir=path.join(box.root,"cfg"+choice);
      await new CredentialStore(configDir).save({key,key_prefix:key.slice(0,12),api_base_url:api.url,created_at:"x"});
      const start=api.requests.length;
      const code=await run(["connect","git",root],{interactive:false,out:()=>{},err:()=>{}},{
        configDir,testApiBaseUrl:api.url,homeDir:configDir,now:()=>now,platform:"darwin",
        runCommand:async()=>({code:0,stdout:"",stderr:""}),
        ask:async q=>{
          if(q.includes("Choose 1–4")) return choice;
          if(q.includes("Upload them")) return "y";
          if(q.includes("untick")) return "";
          throw Error(q);
        }});
      expect(code).toBe(0);
      const sent=api.requests.slice(start);
      expect(sent.find(r=>r.path.endsWith("/repos")&&r.method==="POST")?.body).toMatchObject({label:"sample"});
      const commits=sent.filter(r=>r.path.endsWith("/commits")).flatMap(r=>(r.body as {commits:unknown[]}).commits);
      const expected=ages.filter(age=>age<days).map(age=>now-age*86400000);
      expect(commits.map(c=>Date.parse((c as {authored_at:string}).authored_at)).sort(),choice).toEqual(expected.sort());
    }
  }finally{await api.close();box.cleanup();}
},120000);
