#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_BASE = process.env['CAL_API_URL'] ?? 'https://api.cal.com/v2';
const CAL_API_VERSION = process.env['CAL_API_VERSION'] ?? '2024-08-13';

function getApiKey(): string {
  const key = process.env['CAL_API_KEY'];
  if (!key) throw new Error('CAL_API_KEY environment variable is required');
  return key;
}

async function calFetch(
  path: string,
  options?: RequestInit & { params?: Record<string, string> },
): Promise<Response> {
  let url = `${API_BASE}${path}`;
  if (options?.params) {
    const qs = new URLSearchParams(options.params).toString();
    if (qs) url += `?${qs}`;
  }
  const { params: _, ...fetchOptions } = options ?? {};
  return fetch(url, {
    ...fetchOptions,
    headers: {
      Authorization: `Bearer ${getApiKey()}`,
      'cal-api-version': CAL_API_VERSION,
      'Content-Type': 'application/json',
      ...fetchOptions?.headers,
    },
  });
}

async function assertOk(resp: Response, action: string): Promise<unknown> {
  if (resp.ok) return resp.json();
  const body = await resp.text();
  throw new Error(`${action} failed (${resp.status}): ${body}`);
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return 'N/A';
  try {
    return new Date(iso).toLocaleString('en-US', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch {
    return iso;
  }
}

function formatBooking(b: Record<string, unknown>): string {
  const attendees = Array.isArray(b['attendees'])
    ? (b['attendees'] as Array<Record<string, unknown>>)
        .map((a) => `${String(a['name'] ?? '')} <${String(a['email'] ?? '')}>`)
        .join(', ')
    : 'N/A';

  const guests = Array.isArray(b['guests']) && b['guests'].length > 0
    ? (b['guests'] as string[]).join(', ')
    : 'None';

  const location =
    (b['location'] as string | undefined) ??
    (b['meetingUrl'] as string | undefined) ??
    'N/A';

  return [
    `**${String(b['title'] ?? 'Untitled')}**`,
    `UID: ${String(b['uid'] ?? 'N/A')}`,
    `Status: ${String(b['status'] ?? 'N/A')}`,
    `Start: ${formatDateTime(b['startTime'] as string)}`,
    `End: ${formatDateTime(b['endTime'] as string)}`,
    `Attendees: ${attendees}`,
    `Guests: ${guests}`,
    `Location: ${location}`,
    b['description'] ? `Notes: ${String(b['description'])}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatEventType(et: Record<string, unknown>): string {
  return [
    `**${String(et['title'] ?? 'Untitled')}**`,
    `ID: ${String(et['id'] ?? 'N/A')}`,
    `Slug: ${String(et['slug'] ?? 'N/A')}`,
    `Length: ${String(et['length'] ?? et['lengthInMinutes'] ?? 'N/A')} minutes`,
    et['description'] ? `Description: ${String(et['description'])}` : '',
    `Hidden: ${String(et['hidden'] ?? false)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function formatSchedule(s: Record<string, unknown>): string {
  return [
    `**${String(s['name'] ?? 'Untitled')}**`,
    `ID: ${String(s['id'] ?? 'N/A')}`,
    `Timezone: ${String(s['timeZone'] ?? 'N/A')}`,
    `Default: ${String(s['isDefault'] ?? false)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ── Helper: unwrap Cal.com response data ─────────────────────────────────────

function unwrapData(json: unknown): unknown {
  if (
    json !== null &&
    typeof json === 'object' &&
    'data' in (json as object)
  ) {
    return (json as Record<string, unknown>)['data'];
  }
  return json;
}

// ── Server ────────────────────────────────────────────────────────────────────

const server = new McpServer({ name: 'calcom-mcp-server', version: '1.0.0' });

// ── Bookings ──────────────────────────────────────────────────────────────────

server.tool(
  'list-bookings',
  'List all bookings with optional filters.',
  {
    status: z
      .enum(['upcoming', 'recurring', 'past', 'cancelled', 'unconfirmed'])
      .optional()
      .describe('Filter by booking status'),
    afterStart: z
      .string()
      .optional()
      .describe('ISO 8601 datetime — only bookings starting after this'),
    beforeEnd: z
      .string()
      .optional()
      .describe('ISO 8601 datetime — only bookings ending before this'),
    attendeeEmail: z.string().optional().describe('Filter by attendee email'),
    eventTypeId: z.number().optional().describe('Filter by event type ID'),
    limit: z.number().optional().describe('Maximum number of results'),
    cursor: z.number().optional().describe('Pagination cursor'),
  },
  async ({ status, afterStart, beforeEnd, attendeeEmail, eventTypeId, limit, cursor }) => {
    const params: Record<string, string> = {};
    if (status) params['status'] = status;
    if (afterStart) params['afterStart'] = afterStart;
    if (beforeEnd) params['beforeEnd'] = beforeEnd;
    if (attendeeEmail) params['attendeeEmail'] = attendeeEmail;
    if (eventTypeId !== undefined) params['eventTypeId'] = String(eventTypeId);
    if (limit !== undefined) params['limit'] = String(limit);
    if (cursor !== undefined) params['cursor'] = String(cursor);

    const resp = await calFetch('/bookings', { params });
    const json = await assertOk(resp, 'list-bookings');
    const data = unwrapData(json);
    const bookings = Array.isArray(data) ? data : [];

    if (bookings.length === 0) {
      return textResult('No bookings found matching the given filters.');
    }

    const lines = [
      `## Bookings (${bookings.length} result${bookings.length === 1 ? '' : 's'})`,
      '',
      ...(bookings as Array<Record<string, unknown>>).map(
        (b, i) => `### Booking ${i + 1}\n${formatBooking(b)}`,
      ),
    ];

    return textResult(lines.join('\n\n'));
  },
);

server.tool(
  'get-booking',
  'Get a specific booking by its UID.',
  {
    bookingUid: z.string().describe('The booking UID'),
  },
  async ({ bookingUid }) => {
    const resp = await calFetch(`/bookings/${bookingUid}`);
    const json = await assertOk(resp, 'get-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Details\n\n${formatBooking(booking)}`);
  },
);

server.tool(
  'create-booking',
  'Create a new booking.',
  {
    eventTypeId: z.number().describe('The event type ID to book'),
    start: z.string().describe('ISO 8601 start datetime'),
    attendeeName: z.string().describe('Attendee full name'),
    attendeeEmail: z.string().describe('Attendee email address'),
    attendeeTimeZone: z
      .string()
      .describe('Attendee timezone (e.g. America/New_York)'),
    guests: z
      .array(z.string())
      .optional()
      .describe('Additional guest email addresses'),
    meetingUrl: z.string().optional().describe('Custom meeting URL'),
    location: z.string().optional().describe('Meeting location'),
    notes: z.string().optional().describe('Additional notes for the booking'),
  },
  async ({
    eventTypeId,
    start,
    attendeeName,
    attendeeEmail,
    attendeeTimeZone,
    guests,
    meetingUrl,
    location,
    notes,
  }) => {
    const body: Record<string, unknown> = {
      eventTypeId,
      start,
      attendee: {
        name: attendeeName,
        email: attendeeEmail,
        timeZone: attendeeTimeZone,
      },
    };
    if (guests?.length) body['guests'] = guests;
    if (meetingUrl) body['meetingUrl'] = meetingUrl;
    if (location) body['location'] = location;
    if (notes) body['metadata'] = { notes };

    const resp = await calFetch('/bookings', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'create-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Created\n\n${formatBooking(booking)}`);
  },
);

server.tool(
  'cancel-booking',
  'Cancel a booking by its UID.',
  {
    bookingUid: z.string().describe('The booking UID to cancel'),
    cancellationReason: z
      .string()
      .optional()
      .describe('Reason for cancellation'),
  },
  async ({ bookingUid, cancellationReason }) => {
    const body: Record<string, unknown> = {};
    if (cancellationReason) body['cancellationReason'] = cancellationReason;

    const resp = await calFetch(`/bookings/${bookingUid}/cancel`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'cancel-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Cancelled\n\n${formatBooking(booking)}`);
  },
);

server.tool(
  'reschedule-booking',
  'Reschedule a booking to a new start time.',
  {
    bookingUid: z.string().describe('The booking UID to reschedule'),
    start: z.string().describe('New ISO 8601 start datetime'),
    reschedulingReason: z
      .string()
      .optional()
      .describe('Reason for rescheduling'),
  },
  async ({ bookingUid, start, reschedulingReason }) => {
    const body: Record<string, unknown> = { start };
    if (reschedulingReason) body['reschedulingReason'] = reschedulingReason;

    const resp = await calFetch(`/bookings/${bookingUid}/reschedule`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'reschedule-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Rescheduled\n\n${formatBooking(booking)}`);
  },
);

server.tool(
  'confirm-booking',
  'Confirm a pending booking.',
  {
    bookingUid: z.string().describe('The booking UID to confirm'),
  },
  async ({ bookingUid }) => {
    const resp = await calFetch(`/bookings/${bookingUid}/confirm`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const json = await assertOk(resp, 'confirm-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Confirmed\n\n${formatBooking(booking)}`);
  },
);

server.tool(
  'decline-booking',
  'Decline a pending booking.',
  {
    bookingUid: z.string().describe('The booking UID to decline'),
  },
  async ({ bookingUid }) => {
    const resp = await calFetch(`/bookings/${bookingUid}/decline`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const json = await assertOk(resp, 'decline-booking');
    const booking = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Booking Declined\n\n${formatBooking(booking)}`);
  },
);

// ── Event Types ───────────────────────────────────────────────────────────────

server.tool(
  'list-event-types',
  'List all event types for the authenticated user.',
  {},
  async () => {
    const resp = await calFetch('/event-types');
    const json = await assertOk(resp, 'list-event-types');
    const data = unwrapData(json);

    // Cal.com v2 returns { eventTypeGroups: [...] } or flat array
    let eventTypes: Array<Record<string, unknown>> = [];
    if (Array.isArray(data)) {
      eventTypes = data as Array<Record<string, unknown>>;
    } else if (
      data !== null &&
      typeof data === 'object' &&
      'eventTypeGroups' in (data as object)
    ) {
      const groups = (data as Record<string, unknown>)[
        'eventTypeGroups'
      ] as Array<Record<string, unknown>>;
      for (const group of groups) {
        const ets = group['eventTypes'];
        if (Array.isArray(ets)) {
          eventTypes.push(...(ets as Array<Record<string, unknown>>));
        }
      }
    }

    if (eventTypes.length === 0) {
      return textResult('No event types found.');
    }

    const lines = [
      `## Event Types (${eventTypes.length} result${eventTypes.length === 1 ? '' : 's'})`,
      '',
      ...eventTypes.map((et, i) => `### Event Type ${i + 1}\n${formatEventType(et)}`),
    ];

    return textResult(lines.join('\n\n'));
  },
);

server.tool(
  'get-event-type',
  'Get a specific event type by ID.',
  {
    eventTypeId: z.number().describe('The event type ID'),
  },
  async ({ eventTypeId }) => {
    const resp = await calFetch(`/event-types/${eventTypeId}`);
    const json = await assertOk(resp, 'get-event-type');
    const et = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Event Type Details\n\n${formatEventType(et)}`);
  },
);

const locationSchema = z.object({
  type: z.string().describe('Location type (e.g. integrations:zoom, inPerson)'),
  address: z.string().optional().describe('Physical address if inPerson'),
  link: z.string().optional().describe('Video call link if applicable'),
});

const bookingFieldSchema = z.object({
  type: z.string().describe('Field type (e.g. text, email, phone, select)'),
  name: z.string().describe('Field identifier/key'),
  label: z.string().optional().describe('Display label'),
  required: z.boolean().optional().describe('Whether the field is required'),
  placeholder: z.string().optional().describe('Placeholder text'),
});

server.tool(
  'create-event-type',
  'Create a new event type.',
  {
    title: z.string().describe('Event type title'),
    slug: z.string().describe('URL slug for the event type'),
    description: z.string().optional().describe('Event description'),
    lengthInMinutes: z.number().describe('Duration in minutes'),
    locations: z
      .array(locationSchema)
      .optional()
      .describe('Meeting location options'),
    bookingFields: z
      .array(bookingFieldSchema)
      .optional()
      .describe('Custom booking form fields'),
  },
  async ({ title, slug, description, lengthInMinutes, locations, bookingFields }) => {
    const body: Record<string, unknown> = { title, slug, lengthInMinutes };
    if (description) body['description'] = description;
    if (locations?.length) body['locations'] = locations;
    if (bookingFields?.length) body['bookingFields'] = bookingFields;

    const resp = await calFetch('/event-types', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'create-event-type');
    const et = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Event Type Created\n\n${formatEventType(et)}`);
  },
);

server.tool(
  'update-event-type',
  'Update an existing event type.',
  {
    eventTypeId: z.number().describe('The event type ID to update'),
    title: z.string().optional().describe('New title'),
    slug: z.string().optional().describe('New URL slug'),
    description: z.string().optional().describe('New description'),
    lengthInMinutes: z.number().optional().describe('New duration in minutes'),
    locations: z.array(locationSchema).optional().describe('Updated locations'),
    bookingFields: z
      .array(bookingFieldSchema)
      .optional()
      .describe('Updated booking fields'),
    hidden: z.boolean().optional().describe('Whether the event type is hidden'),
  },
  async ({
    eventTypeId,
    title,
    slug,
    description,
    lengthInMinutes,
    locations,
    bookingFields,
    hidden,
  }) => {
    const body: Record<string, unknown> = {};
    if (title !== undefined) body['title'] = title;
    if (slug !== undefined) body['slug'] = slug;
    if (description !== undefined) body['description'] = description;
    if (lengthInMinutes !== undefined) body['lengthInMinutes'] = lengthInMinutes;
    if (locations !== undefined) body['locations'] = locations;
    if (bookingFields !== undefined) body['bookingFields'] = bookingFields;
    if (hidden !== undefined) body['hidden'] = hidden;

    const resp = await calFetch(`/event-types/${eventTypeId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'update-event-type');
    const et = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Event Type Updated\n\n${formatEventType(et)}`);
  },
);

server.tool(
  'delete-event-type',
  'Delete an event type by ID.',
  {
    eventTypeId: z.number().describe('The event type ID to delete'),
  },
  async ({ eventTypeId }) => {
    const resp = await calFetch(`/event-types/${eventTypeId}`, {
      method: 'DELETE',
    });
    await assertOk(resp, 'delete-event-type');
    return textResult(`Event type ${eventTypeId} has been deleted.`);
  },
);

// ── Slots ─────────────────────────────────────────────────────────────────────

server.tool(
  'get-available-slots',
  'Get available booking slots for an event type within a date range.',
  {
    startTime: z
      .string()
      .describe('ISO 8601 start of the search window (e.g. 2024-09-01T00:00:00Z)'),
    endTime: z
      .string()
      .describe('ISO 8601 end of the search window (e.g. 2024-09-07T23:59:59Z)'),
    eventTypeId: z
      .number()
      .optional()
      .describe('Event type ID (use either this or eventTypeSlug)'),
    eventTypeSlug: z
      .string()
      .optional()
      .describe('Event type slug (use either this or eventTypeId)'),
    duration: z
      .number()
      .optional()
      .describe('Override slot duration in minutes'),
  },
  async ({ startTime, endTime, eventTypeId, eventTypeSlug, duration }) => {
    const params: Record<string, string> = { startTime, endTime };
    if (eventTypeId !== undefined) params['eventTypeId'] = String(eventTypeId);
    if (eventTypeSlug) params['eventTypeSlug'] = eventTypeSlug;
    if (duration !== undefined) params['duration'] = String(duration);

    const resp = await calFetch('/slots/available', { params });
    const json = await assertOk(resp, 'get-available-slots');
    const data = unwrapData(json) as Record<string, unknown>;

    // Slots are returned as { slots: { "YYYY-MM-DD": [{ time: "..." }] } }
    const slotsMap =
      (data?.['slots'] as Record<string, Array<{ time: string }>> | undefined) ?? {};

    const dates = Object.keys(slotsMap).sort();
    if (dates.length === 0) {
      return textResult(
        `No available slots found between ${startTime} and ${endTime}.`,
      );
    }

    const lines = ['## Available Slots', ''];
    for (const date of dates) {
      const daySlots = slotsMap[date] ?? [];
      const times = daySlots
        .map((s) => {
          try {
            return new Date(s.time).toLocaleTimeString('en-US', {
              hour: '2-digit',
              minute: '2-digit',
              timeZoneName: 'short',
            });
          } catch {
            return s.time;
          }
        })
        .join(', ');
      lines.push(`**${date}**: ${times}`);
    }

    const totalSlots = dates.reduce(
      (sum, d) => sum + (slotsMap[d]?.length ?? 0),
      0,
    );
    lines.unshift(
      `## Available Slots (${totalSlots} slot${totalSlots === 1 ? '' : 's'} across ${dates.length} day${dates.length === 1 ? '' : 's'})`,
    );
    lines.splice(1, 1); // remove extra blank line added above

    return textResult(lines.join('\n'));
  },
);

// ── Schedules ─────────────────────────────────────────────────────────────────

const availabilitySlotSchema = z.object({
  days: z
    .array(z.number().min(0).max(6))
    .describe('Days of the week (0=Sun, 1=Mon, ... 6=Sat)'),
  startTime: z.string().describe('Start time (HH:MM format, e.g. 09:00)'),
  endTime: z.string().describe('End time (HH:MM format, e.g. 17:00)'),
});

server.tool(
  'list-schedules',
  'List all availability schedules for the authenticated user.',
  {},
  async () => {
    const resp = await calFetch('/schedules');
    const json = await assertOk(resp, 'list-schedules');
    const data = unwrapData(json);
    const schedules = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];

    if (schedules.length === 0) {
      return textResult('No schedules found.');
    }

    const lines = [
      `## Schedules (${schedules.length} result${schedules.length === 1 ? '' : 's'})`,
      '',
      ...schedules.map((s, i) => `### Schedule ${i + 1}\n${formatSchedule(s)}`),
    ];

    return textResult(lines.join('\n\n'));
  },
);

server.tool(
  'get-schedule',
  'Get a specific availability schedule by ID.',
  {
    scheduleId: z.number().describe('The schedule ID'),
  },
  async ({ scheduleId }) => {
    const resp = await calFetch(`/schedules/${scheduleId}`);
    const json = await assertOk(resp, 'get-schedule');
    const schedule = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Schedule Details\n\n${formatSchedule(schedule)}`);
  },
);

server.tool(
  'create-schedule',
  'Create a new availability schedule.',
  {
    name: z.string().describe('Schedule name'),
    timeZone: z.string().describe('Timezone (e.g. America/New_York)'),
    isDefault: z.boolean().optional().describe('Set as the default schedule'),
    availability: z
      .array(availabilitySlotSchema)
      .optional()
      .describe('Availability windows'),
  },
  async ({ name, timeZone, isDefault, availability }) => {
    const body: Record<string, unknown> = { name, timeZone };
    if (isDefault !== undefined) body['isDefault'] = isDefault;
    if (availability?.length) body['availability'] = availability;

    const resp = await calFetch('/schedules', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'create-schedule');
    const schedule = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Schedule Created\n\n${formatSchedule(schedule)}`);
  },
);

server.tool(
  'update-schedule',
  'Update an existing availability schedule.',
  {
    scheduleId: z.number().describe('The schedule ID to update'),
    name: z.string().optional().describe('New schedule name'),
    timeZone: z.string().optional().describe('New timezone'),
    isDefault: z.boolean().optional().describe('Set as the default schedule'),
    availability: z
      .array(availabilitySlotSchema)
      .optional()
      .describe('New availability windows'),
  },
  async ({ scheduleId, name, timeZone, isDefault, availability }) => {
    const body: Record<string, unknown> = {};
    if (name !== undefined) body['name'] = name;
    if (timeZone !== undefined) body['timeZone'] = timeZone;
    if (isDefault !== undefined) body['isDefault'] = isDefault;
    if (availability !== undefined) body['availability'] = availability;

    const resp = await calFetch(`/schedules/${scheduleId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'update-schedule');
    const schedule = unwrapData(json) as Record<string, unknown>;
    return textResult(`## Schedule Updated\n\n${formatSchedule(schedule)}`);
  },
);

server.tool(
  'delete-schedule',
  'Delete an availability schedule by ID.',
  {
    scheduleId: z.number().describe('The schedule ID to delete'),
  },
  async ({ scheduleId }) => {
    const resp = await calFetch(`/schedules/${scheduleId}`, {
      method: 'DELETE',
    });
    await assertOk(resp, 'delete-schedule');
    return textResult(`Schedule ${scheduleId} has been deleted.`);
  },
);

// ── Profile ───────────────────────────────────────────────────────────────────

server.tool(
  'get-me',
  'Get the authenticated user profile.',
  {},
  async () => {
    const resp = await calFetch('/me');
    const json = await assertOk(resp, 'get-me');
    const me = unwrapData(json) as Record<string, unknown>;

    const lines = [
      '## User Profile',
      '',
      `**Name**: ${String(me['name'] ?? 'N/A')}`,
      `**Email**: ${String(me['email'] ?? 'N/A')}`,
      `**Username**: ${String(me['username'] ?? 'N/A')}`,
      `**Timezone**: ${String(me['timeZone'] ?? 'N/A')}`,
      `**Default Schedule ID**: ${String(me['defaultScheduleId'] ?? 'N/A')}`,
      me['weekStart'] ? `**Week Start**: ${String(me['weekStart'])}` : '',
      me['bio'] ? `**Bio**: ${String(me['bio'])}` : '',
    ].filter(Boolean);

    return textResult(lines.join('\n'));
  },
);

// ── Calendars ─────────────────────────────────────────────────────────────────

server.tool(
  'list-calendars',
  'List all connected calendars for the authenticated user.',
  {},
  async () => {
    const resp = await calFetch('/calendars');
    const json = await assertOk(resp, 'list-calendars');
    const data = unwrapData(json);
    const calendars = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];

    if (calendars.length === 0) {
      return textResult('No connected calendars found.');
    }

    const lines = [
      `## Connected Calendars (${calendars.length})`,
      '',
      ...calendars.map((cal, i) => {
        return [
          `### Calendar ${i + 1}`,
          `**Name**: ${String(cal['name'] ?? 'N/A')}`,
          `**Integration**: ${String(cal['integration'] ?? 'N/A')}`,
          `**External ID**: ${String(cal['externalId'] ?? 'N/A')}`,
          `**Primary**: ${String(cal['primary'] ?? false)}`,
          `**Read-only**: ${String(cal['readOnly'] ?? false)}`,
        ].join('\n');
      }),
    ];

    return textResult(lines.join('\n\n'));
  },
);

server.tool(
  'get-busy-times',
  'Get busy time blocks from connected calendars.',
  {
    dateFrom: z
      .string()
      .describe('ISO 8601 start date (e.g. 2024-09-01T00:00:00Z)'),
    dateTo: z
      .string()
      .describe('ISO 8601 end date (e.g. 2024-09-07T23:59:59Z)'),
    calendarsToLoad: z
      .array(
        z.object({
          credentialId: z.number().describe('Calendar credential ID'),
          externalId: z.string().describe('External calendar ID'),
        }),
      )
      .optional()
      .describe('Specific calendars to load (defaults to all)'),
  },
  async ({ dateFrom, dateTo, calendarsToLoad }) => {
    const params: Record<string, string> = { dateFrom, dateTo };
    if (calendarsToLoad?.length) {
      params['calendarsToLoad'] = JSON.stringify(calendarsToLoad);
    }

    const resp = await calFetch('/calendars/busy-times', { params });
    const json = await assertOk(resp, 'get-busy-times');
    const data = unwrapData(json);
    const busyTimes = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];

    if (busyTimes.length === 0) {
      return textResult(
        `No busy times found between ${dateFrom} and ${dateTo}.`,
      );
    }

    const lines = [
      `## Busy Times (${busyTimes.length} block${busyTimes.length === 1 ? '' : 's'})`,
      '',
      ...busyTimes.map((bt) => {
        const start = formatDateTime(bt['start'] as string);
        const end = formatDateTime(bt['end'] as string);
        const title = bt['title'] ? ` — ${String(bt['title'])}` : '';
        return `- ${start} → ${end}${title}`;
      }),
    ];

    return textResult(lines.join('\n'));
  },
);

// ── Out of Office ─────────────────────────────────────────────────────────────

server.tool(
  'list-out-of-office',
  'List all out-of-office entries for the authenticated user.',
  {},
  async () => {
    const resp = await calFetch('/out-of-office');
    const json = await assertOk(resp, 'list-out-of-office');
    const data = unwrapData(json);
    const entries = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];

    if (entries.length === 0) {
      return textResult('No out-of-office entries found.');
    }

    const lines = [
      `## Out of Office (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'})`,
      '',
      ...entries.map((ooo, i) => {
        return [
          `### Entry ${i + 1}`,
          `**ID**: ${String(ooo['id'] ?? 'N/A')}`,
          `**Start**: ${formatDateTime(ooo['start'] as string)}`,
          `**End**: ${formatDateTime(ooo['end'] as string)}`,
          ooo['notes'] ? `**Notes**: ${String(ooo['notes'])}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      }),
    ];

    return textResult(lines.join('\n\n'));
  },
);

server.tool(
  'create-out-of-office',
  'Create an out-of-office entry.',
  {
    start: z.string().describe('ISO 8601 start datetime'),
    end: z.string().describe('ISO 8601 end datetime'),
    notes: z.string().optional().describe('Optional notes about the OOO'),
    toUserId: z
      .number()
      .optional()
      .describe('User ID to redirect bookings to while out of office'),
  },
  async ({ start, end, notes, toUserId }) => {
    const body: Record<string, unknown> = { start, end };
    if (notes) body['notes'] = notes;
    if (toUserId !== undefined) body['toUserId'] = toUserId;

    const resp = await calFetch('/out-of-office', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const json = await assertOk(resp, 'create-out-of-office');
    const ooo = unwrapData(json) as Record<string, unknown>;

    return textResult(
      [
        '## Out of Office Created',
        '',
        `**ID**: ${String(ooo['id'] ?? 'N/A')}`,
        `**Start**: ${formatDateTime(ooo['start'] as string)}`,
        `**End**: ${formatDateTime(ooo['end'] as string)}`,
        ooo['notes'] ? `**Notes**: ${String(ooo['notes'])}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  },
);

server.tool(
  'delete-out-of-office',
  'Delete an out-of-office entry by ID.',
  {
    outOfOfficeId: z.number().describe('The out-of-office entry ID to delete'),
  },
  async ({ outOfOfficeId }) => {
    const resp = await calFetch(`/out-of-office/${outOfOfficeId}`, {
      method: 'DELETE',
    });
    await assertOk(resp, 'delete-out-of-office');
    return textResult(`Out-of-office entry ${outOfOfficeId} has been deleted.`);
  },
);

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
