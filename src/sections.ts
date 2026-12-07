export interface SectionData {
  sessionGoal: string[];
  /** Live tasks from the newest tau task result; absent when no task list exists. */
  openTasks?: string[];
  outstandingContext: string[];
  filesAndChanges: string[];
  commits: string[];
  userPreferences: string[];
  briefTranscript: string;
}
