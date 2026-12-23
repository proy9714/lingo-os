// Subjects and formats as the app names them (backend services/subjects.py and variety.py have the lists).

export const SUBJECTS: Record<string, string> = {
  crime: "True crime", cooking: "Cooking", travel: "Travel", history: "History", science: "Science", nature: "Nature", tech: "Technology",
  sport: "Sport", music: "Music", film: "Film & TV", games: "Games", culture: "Books & culture", society: "Politics & society", business: "Money & work",
  health: "Health", everyday: "Everyday life",
};

/** Of one card, and of many. */
export const FORMATS: Record<string, [string, string]> = {
  lesson: ["Lesson", "Lessons"], news: ["News", "News"], documentary: ["Documentary", "Documentaries"], interview: ["Interview", "Interviews"],
  vlog: ["Vlog", "Vlogs"], story: ["Story", "Stories"], comedy: ["Comedy", "Comedy"], talk: ["Talk", "Talk shows"],
  encyclopedia: ["Encyclopedia", "Encyclopedia articles"],
};

const capital = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
export const subjectName = (subject: string) => SUBJECTS[subject] ?? capital(subject);
export const formatName = (format: string) => FORMATS[format]?.[0] ?? capital(format);
export const formatsName = (format: string) => FORMATS[format]?.[1] ?? capital(format);
/** In the middle of a sentence. */
export const lower = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
