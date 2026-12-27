// The rest of one event, when the person opens it on the Calendar page: its notes, who takes part and how it repeats. It is
// read at that moment and goes to the window that asked. It is never kept, so nothing else in the app comes across it.
import { MAX_OPEN_NOTES } from "../../shared/page-changes.ts";
import { type EventDetails, type PageAccount, type Person, samePageAccount } from "../../shared/pages.ts";
import { calDavEvent } from "../connectors/direct/caldav-page.ts";
import { fileDetails, type Told } from "../connectors/direct/calendar-details.ts";
import { ruleDetails } from "../connectors/direct/calendar-repeat.ts";
import { macCalendarDetails } from "../connectors/direct/mac-calendar.ts";
import { user } from "../store/db.ts";
import { calendarSecret } from "./calendar.ts";
import { hostedReader } from "./hosted.ts";
import { hostedDetails } from "./hosted-calendar.ts";
import { PageError } from "./page-error.ts";
import { type Look, lookAt } from "./refresh.ts";
import { calendarShelf, connected } from "./shown-accounts.ts";

const MAX_PEOPLE = 100;
/** Links that open a meeting, for a calendar that only has them somewhere in its text. */
const MEETING = /https:\/\/(?:(?:[\w-]+\.)*zoom\.us\/(?:j|my|w|s|wc)\/|meet\.google\.com\/|teams\.microsoft\.com\/(?:l\/meetup-join|meet)\/|teams\.live\.com\/meet\/|(?:[\w-]+\.)+webex\.com\/(?:meet|join|[\w-]+\/j\.php)|facetime\.apple\.com\/join|whereby\.com\/|meet\.jit\.si\/)[^\s<>"'\])}]+/i;
const isLink = (value = "") => /^https:\/\/[^/\s]+\S*$/.test(value) && value.length <= 2_000;

const plain = (value = "", max = 200) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max);
/** A name that looks like an address could pretend to be someone else, so then only the real address is shown. */
function named({ name, address, ...rest }: Person): Person[] {
  const where = plain(address, 320), who = plain(name), called = who && who.toLowerCase() !== where.toLowerCase() && !(where && who.includes("@")) ? who : "";
  return where || called || rest.you ? [{ ...(called ? { name: called } : {}), ...(where ? { address: where } : {}), ...rest }] : [];
}

/** Everyone once, whoever set it up first and the person next. */
function together(people: readonly Person[], organizer: Person | undefined, own: string | undefined): Person[] {
  const same = (a: Person, b: Person) => a.address ? a.address.toLowerCase() === b.address?.toLowerCase() : !b.address && a.name === b.name;
  const mine = (person: Person): Person => person.you || own && person.address?.toLowerCase() === own ? { ...person, you: true } : person;
  const [host] = organizer ? named(organizer) : [], all = people.flatMap(named);
  const listed = host && !all.some(person => same(host, person)) ? [host, ...all] : all;
  const rank = ({ organizer: first, you }: Person) => first ? 0 : you ? 1 : 2;
  return listed.map(person => mine(host && same(host, person) ? { ...person, organizer: true } : person)).sort((a, b) => rank(a) - rank(b));
}

function ready({ notes = "", cut, url, people = [], organizer, others = 0, join, repeat }: Told, place: string | undefined, own?: string): EventDetails {
  const words = notes.replace(/\r\n?/g, "\n").trim(), all = together(people, organizer, own);
  // A calendar can say that the person set up an event of their own.
  const guests = all.length === 1 && all[0]?.you ? [] : all, more = others + Math.max(0, guests.length - MAX_PEOPLE);
  const meeting = isLink(join) ? join : [url, place, words].map(text => MEETING.exec(text ?? "")?.[0]).find(isLink);
  return {
    ...(words ? { notes: words.slice(0, MAX_OPEN_NOTES) } : {}), ...(cut || words.length > MAX_OPEN_NOTES ? { cut: true } : {}), ...(guests.length ? { people: guests.slice(0, MAX_PEOPLE) } : {}), ...(more ? { others: more } : {}),
    ...(meeting ? { join: meeting } : {}), ...(isLink(url) && url !== meeting ? { url } : {}), ...(repeat ? { repeat } : {}),
  };
}

async function read(userId: string, { account, signal, run }: Look, place: NonNullable<ReturnType<typeof placeOf>["place"]>, start: string): Promise<Told> {
  if ("id" in place) {
    const { app } = account;
    if (app !== "google-calendar" && app !== "outlook") throw new PageError(404, "This event is no longer here.");
    return run(() => hostedDetails(app, hostedReader(userId, account.accountId, signal), place, start));
  }
  const { app, secret } = calendarSecret(account);
  if ("url" in place) {
    if (app === "mac-calendar") throw new PageError(404, "This event is no longer here.");
    const file = calDavEvent(secret, place.url, place.version).read;
    return fileDetails(await run(file.read, file.authorize), place.occurrence, secret.email ?? "");
  }
  const one = macCalendarDetails(secret, place), { rules, since, zone, ...told } = await run(one.read, one.authorize);
  return { ...told, ...(rules ? { repeat: ruleDetails(rules, since, zone, start) } : {}) };
}

function placeOf(userId: string, account: PageAccount, id: string) {
  const source = calendarShelf.read(user(userId)).find(item => samePageAccount(item, account)), event = source?.events.find(item => item.id === id);
  return { source, event, place: event?.ref ?? event?.kept };
}

export async function eventDetails(userId: string, account: PageAccount, id: string): Promise<EventDetails> {
  const { source, event, place } = placeOf(userId, account, id);
  if (!event || !place) throw new PageError(404, "This event is no longer here.");
  // An older Mac app has no answer to this.
  if (account.app === "mac-calendar" && !source?.can?.includes("repeat")) return { outdated: true };
  const answer = await lookAt(calendarShelf, userId, account, look => read(userId, look, place, event.start), { part: true });
  if (!answer) throw new PageError(409, "This event could not be read.");
  // Most accounts are named after their address. Any other name is nobody's.
  return ready(answer.found, event.place, connected(user(userId), account).account?.label.trim().toLowerCase());
}
