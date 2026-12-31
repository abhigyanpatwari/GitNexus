const instructionFiles = ['AGENTS.md', 'CLAUDE.md'] as const;
export type InstructionFile = (typeof instructionFiles)[number];

export function selectedInstructionFiles(selected?: InstructionFile): InstructionFile[] {
  return instructionFiles.filter((name) => selected === undefined || name === selected);
}
