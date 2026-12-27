import React from 'react';
import type { Zone } from '../../../shared/boundaryZones';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Button } from '../../components/ui/button';
import { Sheet } from '../../components/ui/sheet';
import { ZoneRing } from './ZoneRing';
import { THIS_HOST } from '../thisHost';

interface HelpSection {
  id: string;
  heading: string;
  /** The zone this section explains: its ring leads the heading. */
  ring?: { zone: Zone; onThisMac?: boolean };
  paragraphs?: string[];
  items?: React.ReactNode[];
}

const INTRO =
  `Everything a chat sends goes somewhere: your words and the reply go to a model, and tools can send searches, page requests or records to other places. ${APP_NAME} puts each of these routes in one of three zones, by who could read what travels on it.`;

/**
 * The prototype's help page text, changed where the build differs: add-on tools count as unknown
 * until confirmed, commands and image reading are outside, a model on another machine or shared by
 * a Circle member is outside, a fallback to a lower zone is named, and the private project floor
 * doesn't add "can still run in this project" to the line yet (spec phase 6).
 */
const SECTIONS: HelpSection[] = [
  {
    id: 'inside',
    heading: 'Inside',
    ring: { zone: 'inside', onThisMac: true },
    paragraphs: [
      `Only you can read it. A model on ${THIS_HOST} is inside, and so are tools that read and write within your stack or on ${THIS_HOST}. The ring has a dot when the data stays on ${THIS_HOST}.`,
      `A confidential provider at level A is inside too, without the dot. Your data leaves ${THIS_HOST}, but it’s sealed to hardware ${APP_NAME} checks, running code ${APP_NAME} checks against published builds. Nobody at the provider can read it.`,
    ],
  },
  {
    id: 'edge',
    heading: 'At the edge',
    ring: { zone: 'edge' },
    paragraphs: [
      `A confidential provider at level B. Your data is sealed to hardware ${APP_NAME} checks, but ${APP_NAME} can’t check which code runs inside it. Nobody can read it if the provider runs what it says.`,
    ],
  },
  {
    id: 'outside',
    heading: 'Outside',
    ring: { zone: 'outside' },
    paragraphs: [
      'The company that receives it can read it. Cloud models are outside, as are confidential providers at level C, web search, page reads and the browser. Being outside isn’t a fault; it’s where most of the internet is. It’s marked so you know.',
      'A model a Circle member shares with you is outside, because they can read what it receives. So is a local model on another machine, because whoever runs that machine could read it.',
      `Commands are outside, because a command can reach the internet and ${APP_NAME} can’t tell where from the command. So are image generation and reading aloud, which send your text to a service. Reading an image counts as outside too: when the chat’s model can’t read images, your stack may send the image to an image service.`,
      `A tool ${APP_NAME} doesn’t know counts as outside until ${APP_NAME} knows where it sends data. That includes the tools add-ons and skills add, even an add-on that runs on ${THIS_HOST}. ${APP_NAME} moves a tool inside only once its source shows where its data goes.`,
    ],
  },
  {
    id: 'shows',
    heading: `What ${APP_NAME} shows`,
    items: [
      <>
        Above the message field, where your next message will go: one ring for your words and one for the chat’s
        tools, with how many send data out and how many stay inside. When everything is inside, it reads{' '}
        <b>Inside the boundary</b>. Select it to see each route’s destination and why it’s in that zone, and which model
        the chat falls back to if that one is further out.
      </>,
      <>
        Under a reply, a dashed line when that turn sent something outside, with what kind, how many and where. A turn
        that stayed inside has no line. A reply that came from a fallback further out gets a line too.
      </>,
      <>
        In the chat’s top bar, the ring reads <b>Nothing left</b> or how many things left. Select it to see each destination with a count. It never holds what was sent, and it’s
        deleted with the chat. Turns {APP_NAME} didn’t run, such as scheduled jobs, aren’t counted.
      </>,
    ],
  },
  {
    id: 'private',
    heading: 'Private projects',
    paragraphs: [
      `A private project keeps your words and replies inside: a model on ${THIS_HOST} or a provider at level A, unless you change that in Pool settings or allow level B for one project. It doesn’t cover tools yet, because ${APP_NAME} can’t switch a tool off for one chat. Tools that reach outside still show above the message field and can still run in the project.`,
      'The Tools switch next to the message field asks the agent not to use tools, but your stack still offers them, so the line keeps listing them.',
    ],
  },
];

/** Inside and outside the boundary: the zones help page (boundary zones decision 13). */
export const ZonesHelpSheet: React.FC<{
  open: boolean;
  onClose: () => void;
}> = ({ open, onClose }) => (
  <Sheet
    open={open}
    onClose={onClose}
    titleId="zones-help-title"
    backdropClassName="wb-zones-help-backdrop"
    className="wb-zones-help"
    title="Inside and outside the boundary"
    actions={<Button onClick={onClose}>Done</Button>}
  >
    <p>{INTRO}</p>
    {SECTIONS.map((section) => (
      <section key={section.id} aria-labelledby={`zones-help-${section.id}`}>
        <h3 id={`zones-help-${section.id}`}>
          {section.ring ? <ZoneRing zone={section.ring.zone} onThisMac={section.ring.onThisMac} decorative /> : null}
          {section.heading}
        </h3>
        {section.paragraphs?.map((paragraph) => (
          <p key={paragraph}>{paragraph}</p>
        ))}
        {section.items ? (
          <ul>
            {section.items.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        ) : null}
      </section>
    ))}
  </Sheet>
);

/** The **About zones** link that opens the help page. */
export const AboutZonesLink: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <Button variant="link" size="sm" className="h-auto p-0" onClick={onClick}>
    About zones
  </Button>
);
