import ModuleWorkspace, { type WorkspaceConfig } from "@/components/ModuleWorkspace";

const config: WorkspaceConfig = {
  eyebrow: "ACADEMIC MASTER DATA",
  title: "Subjects",
  description: "Maintain the subject catalogue, course mapping, chapters and required skills.",
  notice: "The ZIP includes subject CRUD and chapter management. The current TypeScript project has not yet migrated the Subject schema or subject/chapter APIs.",
  sections: [
    { title: "Subject register", description: "Create and maintain subjects used by courses.", items: ["Subject name and unique code", "Course mapping and ordering", "Active/inactive state"] },
    { title: "Chapters and topics", description: "Break subjects into teachable units.", items: ["Chapter title and sequence", "Topic and practical mapping", "Estimated teaching hours"] },
    { title: "Skills mapping", description: "Connect subjects to faculty and course skill requirements.", items: ["Skill tags", "Faculty skill matching", "Course coverage review"] }
  ]
};
export default function Page() { return <ModuleWorkspace config={config} />; }
