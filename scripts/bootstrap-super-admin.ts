import "dotenv/config";
import { promises as dnsPromises, setServers } from "node:dns";
import mongoose from "mongoose";
import { compare, hash } from "bcryptjs";
import { z } from "zod";
import User from "../src/models/User";

const input=z.object({
  MONGODB_URI:z.string().min(1),
  SUPER_ADMIN_NAME:z.string().trim().min(2).max(120),
  SUPER_ADMIN_EMAIL:z.string().trim().email().transform(v=>v.toLowerCase()),
  SUPER_ADMIN_PASSWORD:z.string().min(8).max(200)
});
async function main(){
  const parsed=input.safeParse(process.env);
  if(!parsed.success){ console.error("Set MONGODB_URI, SUPER_ADMIN_NAME, SUPER_ADMIN_EMAIL and a SUPER_ADMIN_PASSWORD of at least 8 characters."); process.exitCode=1; return; }
  const dnsServers = process.env.MONGODB_DNS_SERVERS
    ?.split(",")
    .map((server) => server.trim())
    .filter(Boolean);
  if (dnsServers?.length) {
    setServers(dnsServers);
    dnsPromises.setServers(dnsServers);
  }
  await mongoose.connect(parsed.data.MONGODB_URI,{serverSelectionTimeoutMS:10000});
  try {
    const email=parsed.data.SUPER_ADMIN_EMAIL;
    const otherAdmin=await User.findOne({role:"SUPER_ADMIN",email:{$ne:email}}).select("email").lean();
    if(otherAdmin) throw new Error(`A different Super Admin (${otherAdmin.email}) already exists in this database. Bootstrap will not replace it.`);
    const target=await User.findOne({email}).select("_id role").lean();
    const passwordHash=await hash(parsed.data.SUPER_ADMIN_PASSWORD,12);
    if(target){
      await User.updateOne(
        {_id:target._id},
        {$set:{name:parsed.data.SUPER_ADMIN_NAME,email,passwordHash,role:"SUPER_ADMIN",status:"ACTIVE",permissions:[]},$inc:{sessionVersion:1}},
        {runValidators:true}
      );
    }else{
      await User.create({name:parsed.data.SUPER_ADMIN_NAME,email,passwordHash,role:"SUPER_ADMIN",status:"ACTIVE",permissions:[],sessionVersion:1});
    }
    const saved=await User.findOne({email}).select("+passwordHash").lean();
    if(!saved||!(await compare(parsed.data.SUPER_ADMIN_PASSWORD,saved.passwordHash))) throw new Error("Super Admin verification failed after bootstrap.");
    console.log(target?"Super Admin repaired: password, role and status refreshed.":"Initial Super Admin created.");
    console.log(`Database: ${mongoose.connection.db?.databaseName||"(unknown)"}; login email: ${email}`);
  } finally { await mongoose.disconnect(); }
}
main().catch(error=>{ console.error(error instanceof Error?error.message:"Bootstrap failed"); process.exitCode=1; });
