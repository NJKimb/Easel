// What the start form suggests: things to draw, and papers to draw them on.

/** Drawable ideas: a clear subject, a light, a mood, and nothing that needs lettering or a likeness. */
export const IDEAS: readonly { label: string; prompt: string }[] = [
  { label: "Fox in the snow", prompt: "A fox asleep in fresh snow, curled up nose to tail, early light from the left" },
  { label: "Night train", prompt: "A night train crossing a high viaduct, its windows glowing, a valley full of fog below" },
  { label: "Three pears", prompt: "Three pears on a wooden table by a window, one of them cut in half, soft side light" },
  { label: "Old greenhouse", prompt: "An abandoned greenhouse taken over by ferns and vines, light falling through broken panes" },
  { label: "Harbor at dusk", prompt: "A small harbor at dusk: two fishing boats, a stone pier, lamps reflected in still water" },
  { label: "Owl", prompt: "A barn owl looking straight at us from a dark barn window" },
  { label: "Rainy street", prompt: "A narrow street in the rain at night, one figure under an umbrella, shop lights on wet cobbles" },
  { label: "Teapot", prompt: "A dented copper teapot and a white cup, strong light, crisp reflections" },
  { label: "Mountain hut", prompt: "A mountain hut with smoke rising from the chimney, a ridge of peaks behind it, last light on the snow" },
  { label: "Koi pond", prompt: "Koi in a dark pond seen from above, ripples, a few lily pads and one fallen maple leaf" },
  { label: "Bicycle", prompt: "An old bicycle leaning against a sunlit yellow wall, long shadows, a basket of bread" },
  { label: "Whale", prompt: "A whale passing slowly under a tiny rowing boat, seen from the side, deep blue water" },
  { label: "Hands", prompt: "A study of two old hands peeling an orange, in charcoal" },
  { label: "Desert road", prompt: "An empty road through a desert at noon, one gas station, enormous sky" },
  { label: "Heron", prompt: "A heron standing in reeds in morning mist, only a few colors" },
  { label: "Attic desk", prompt: "A cluttered desk under a slanted attic window: books, a lamp, a sleeping cat, rain outside" },
  { label: "Windmill", prompt: "A windmill on a flat green plain, fast clouds, their shadows running over the fields" },
  { label: "Jellyfish", prompt: "Three jellyfish drifting in black water, glowing softly from the inside" },
  { label: "Market stall", prompt: "A market stall with crates of lemons, eggplants and tomatoes under a striped awning" },
  { label: "Birch wood", prompt: "A birch wood in late autumn, pale trunks, orange leaves on the ground, a path leading in" },
  { label: "Lighthouse", prompt: "A lighthouse on a cliff in a storm, big waves below, one beam of light" },
  { label: "Violin", prompt: "A violin lying on crumpled blue cloth, warm varnish, seen slightly from above" },
  { label: "City roofs", prompt: "Rooftops of an old town at sunrise: chimneys, antennas, one open window with a red curtain" },
  { label: "Sleeping dragon", prompt: "A small dragon asleep on a pile of books in a quiet library, one candle burning" },
  { label: "Portrait in profile", prompt: "A woman in profile reading by a window, loose charcoal lines, light on her face and hands" },
  { label: "Cactus shelf", prompt: "Seven little cacti in mismatched pots on a shelf, flat cheerful colors, clean ink outlines" },
  { label: "Moonlit lake", prompt: "A lake under a full moon, one pine on a rock, the moon's path on the water, mostly dark blues" },
  { label: "Snail", prompt: "A snail climbing a wet blade of grass after the rain, very close, everything else out of focus" },
  { label: "Tram stop", prompt: "People waiting at a tram stop on a winter evening, breath in the air, a yellow tram coming" },
  { label: "Astronaut's garden", prompt: "An astronaut watering tomato plants inside a glass dome, a gray planet outside" },
];

/** What one might want when carrying on with an earlier drawing. */
export const CARRY_ON: readonly { label: string; prompt: string }[] = [
  { label: "Finish it", prompt: "Finish this drawing: bring every part to the same level, then sign it" },
  { label: "Deepen the light", prompt: "Deepen the light and shadow, so the forms stand out" },
  { label: "Turn it to night", prompt: "Turn this scene to night, with one warm light in it" },
  { label: "Fill the background", prompt: "Work on the background so the subject doesn't float" },
];

/** `n` different ones, in a random order, leaving out what was just shown if there is enough else. */
export function pick<T>(from: readonly T[], n: number, not: readonly T[] = [], random: () => number = Math.random): T[] {
  const fresh = from.filter((x) => !not.includes(x));
  const pool = fresh.length >= n ? fresh : [...from];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n);
}

/** Papers one can buy in a shop, more or less. */
export const PAPERS: readonly { name: string; color: string }[] = [
  { name: "Warm white", color: "#fbf8f1" },
  { name: "Bright white", color: "#ffffff" },
  { name: "Cream", color: "#f3e8cf" },
  { name: "Sand", color: "#dccbad" },
  { name: "Kraft", color: "#bf9a6c" },
  { name: "Rose gray", color: "#cdb8b0" },
  { name: "Gray", color: "#b4b2ac" },
  { name: "Blue gray", color: "#8d9dab" },
  { name: "Sage", color: "#a9b39a" },
  { name: "Midnight", color: "#1f2a44" },
  { name: "Black", color: "#18181b" },
];

/** What a paper is called; a color of your own is just that. */
export const paperName = (color: string): string => PAPERS.find((p) => p.color === color.toLowerCase())?.name ?? "Your own color";
