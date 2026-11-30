import { STORAGE_KEY } from "./constants";
import { createDefaultProject, parseProject } from "./model";
import type { Project } from "./types";

export function loadProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultProject();
    return parseProject(JSON.parse(raw)) ?? createDefaultProject();
  } catch {
    return createDefaultProject();
  }
}

export function saveProject(project: Project): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
}

export function clearStoredProject(): void {
  localStorage.removeItem(STORAGE_KEY);
}
