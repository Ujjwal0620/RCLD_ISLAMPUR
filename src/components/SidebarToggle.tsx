"use client";

import { PanelLeftClose, PanelLeftOpen } from "lucide-react";

export default function SidebarToggle() {
  return <button type="button" className="sidebar-toggle" aria-label="Toggle navigation" onClick={() => document.querySelector(".erp-shell")?.classList.toggle("sidebar-collapsed")}><PanelLeftClose size={16} className="sidebar-toggle-close" /><PanelLeftOpen size={16} className="sidebar-toggle-open" /></button>;
}
