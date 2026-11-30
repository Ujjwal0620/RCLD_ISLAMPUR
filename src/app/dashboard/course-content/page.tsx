import ModuleWorkspace, { type WorkspaceConfig } from "@/components/ModuleWorkspace";

const config: WorkspaceConfig = {
  eyebrow: "ACADEMIC MASTER DATA",
  title: "Course Content",
  description: "Build and maintain course-wise syllabus, modules, topics and practical content.",
  notice: "The ZIP includes a content builder and batch-level content progress APIs. The current TypeScript project does not yet have the syllabus hierarchy, content assignment or teaching-progress records.",
  sections: [
    { title: "Syllabus structure", description: "Organize the learning path for each course.", items: ["Course and term mapping", "Modules and topics", "Theory and practical classification"] },
    { title: "Learning resources", description: "Attach teaching resources to syllabus topics.", items: ["Notes and reference links", "Documents and practical files", "Resource visibility and versioning"] },
    { title: "Teaching progress", description: "Track planned and completed topics per batch.", items: ["Faculty topic completion", "Batch-wise progress", "Pending syllabus and coverage reports"] }
  ]
};
export default function Page() { return <ModuleWorkspace config={config} />; }
