import {
  ArrowRight, Bell, BookOpen, Briefcase, CalendarCheck, CalendarDays, ChartColumn, ChefHat, CircleHelp,
  ClipboardCheck, Clock3, Coffee, CornerUpRight, FileCheck, Flag, Footprints, Handshake, Hash, Lightbulb,
  ListChecks, ListTodo, Luggage, MapPin, MessagesSquare, Monitor, Moon, Music, Phone, Receipt, RotateCcw,
  Ruler, Scale, Shirt, Signpost, StickyNote, Target, Thermometer, Ticket, Users, UtensilsCrossed, Volume2,
  type LucideIcon,
} from "lucide-react";
import type { CustomScene } from "../lib/api";

export type RehearsalAir = "cafe" | "cafe-rain" | "daylight" | "sky" | "leaves" | "lamplight" | "screen" | "water";

interface RehearsalScene {
  image: string;
  small: string;
  air: RehearsalAir;
  icons: readonly LucideIcon[];
}

const themes: Record<string, Pick<RehearsalScene, "air" | "icons">> = {
  airport: { air: "sky", icons: [Ticket, Luggage, Signpost] },
  hotel: { air: "lamplight", icons: [Bell, Coffee, Clock3] },
  doctor: { air: "daylight", icons: [Thermometer, Moon, CalendarCheck] },
  restaurant: { air: "lamplight", icons: [UtensilsCrossed, ChefHat, Receipt] },
  shopping: { air: "daylight", icons: [Shirt, Ruler, RotateCcw] },
  directions: { air: "leaves", icons: [MapPin, Footprints, CornerUpRight] },
  interview: { air: "daylight", icons: [Briefcase, ListChecks, Target] },
  party: { air: "lamplight", icons: [Users, Music, MessagesSquare] },
  friend: { air: "leaves", icons: [MessagesSquare, BookOpen, CalendarDays] },
  standup: { air: "daylight", icons: [StickyNote, Flag, ListTodo] },
  presentation: { air: "screen", icons: [ChartColumn, ClipboardCheck, CircleHelp] },
  networking: { air: "daylight", icons: [Briefcase, Lightbulb, Handshake] },
  phone: { air: "daylight", icons: [Phone, Hash, ListChecks] },
  negotiation: { air: "lamplight", icons: [CalendarDays, Scale, FileCheck] },
  videocall: { air: "screen", icons: [Volume2, Monitor, ListTodo] },
  oneonone: { air: "daylight", icons: [MessagesSquare, ChartColumn, CalendarCheck] },
  pitch: { air: "screen", icons: [Flag, Lightbulb, ArrowRight] },
  custom: { air: "daylight", icons: [] },
  ferry: { air: "water", icons: [] },
  rail: { air: "sky", icons: [] },
  bank: { air: "lamplight", icons: [] },
  pharmacy: { air: "daylight", icons: [] },
  apartment: { air: "lamplight", icons: [] },
  library: { air: "daylight", icons: [] },
  market: { air: "leaves", icons: [] },
  museum: { air: "lamplight", icons: [] },
  gym: { air: "daylight", icons: [] },
};

const images = import.meta.glob<string>("../assets/prep/scenes/*.webp", { eager: true, import: "default" });
const scenes: Record<string, RehearsalScene> = Object.fromEntries(
  Object.entries(themes).map(([name, theme]) => [name, {
    ...theme,
    image: images[`../assets/prep/scenes/${name}.webp`],
    small: images[`../assets/prep/scenes/${name}-small.webp`],
  }]),
);

// Prefer a place named in the title, then look at the role, goal and scene setup.
const settings: readonly [id: string, keywords: RegExp][] = [
  ["ferry", /\b(?:ferr(?:y|ies)|harbou?r|pier|marina|cruise terminal)\b|渡轮|轮渡|游轮|码头|港口/i],
  ["rail", /\b(?:railway|railroad|rail station|train (?:station|ticket|travel)|subway|metro)\b|火车站|高铁|地铁|铁路/i],
  ["bank", /\b(?:bank(?:ing)?|bank teller|currency exchange|open(?:ing)? a (?:bank )?account)\b|银行|开户|柜员|换汇/i],
  ["pharmacy", /\b(?:pharmacy|pharmacist|drugstore|chemist's)\b|药店|药房|药剂师/i],
  ["apartment", /\b(?:apartment|landlord|tenant|roommate|rent(?:al)? agreement)\b|房东|租客|租房|公寓|合租/i],
  ["library", /\b(?:librar(?:y|ian)|classroom|campus|school)\b|图书馆|借书|教室|学校|校园/i],
  ["market", /\b(?:farmers['’]? market|produce market|market stall|street market)\b|菜市场|集市|摊位/i],
  ["museum", /\b(?:museum|art gallery|exhibit(?:ion)?)\b|博物馆|美术馆|展览/i],
  ["gym", /\b(?:gym|fitness cent(?:er|re)|personal train(?:er|ing))\b|健身|私教/i],
  ["airport", /\b(?:airport|boarding gate|airline|flight)\b|机场|值机|登机口|航班/i],
  ["doctor", /\b(?:doctor|dentist|hospital|clinic|health cent(?:er|re))\b|诊室|问诊|看医生|诊所|医院|牙医/i],
  ["hotel", /\b(?:hotel|inn|room service|guesthouse)\b|酒店|宾馆|旅店|退房/i],
  ["restaurant", /\b(?:restaurant|caf[eé]|coffee shop|barista|waiter)\b|咖啡店|咖啡馆|餐馆|餐厅|点餐/i],
  ["shopping", /\b(?:clothing (?:shop|store)|retail|fitting room|refund)\b|服装店|试衣|买衣服|退货/i],
  ["friend", /\b(?:park|garden|picnic)\b|公园|花园|野餐/i],
  ["interview", /\b(?:job interview|recruiter|hiring manager)\b|面试|招聘/i],
  ["videocall", /\b(?:video call|online meeting|screen share)\b|视频会议|网课|共享屏幕/i],
  ["standup", /\b(?:office|workplace|team meeting|standup|colleague)\b|办公室|开会|同事|站会/i],
];

export function rehearsalScene(id: string, custom?: CustomScene | null): RehearsalScene {
  if (id === "custom" && custom) {
    if (custom.rehearsal_theme && Object.prototype.hasOwnProperty.call(scenes, custom.rehearsal_theme)) {
      return scenes[custom.rehearsal_theme];
    }
    for (const text of [`${custom.title_zh ?? ""} ${custom.title}`, custom.goal, custom.partner_role, custom.persona, custom.opening_line]) {
      const setting = settings.find(([, keywords]) => keywords.test(text));
      if (setting) return scenes[setting[0]];
    }
  }
  return scenes[id] ?? scenes.custom;
}
