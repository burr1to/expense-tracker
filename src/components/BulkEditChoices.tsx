"use client";

import { DatePicker } from "@mantine/dates";
import { Popover } from "@mantine/core";
import { CaretDown, Check } from "@phosphor-icons/react";
import { useState } from "react";
import { formatLedgerDate } from "../lib/dates";
import { shiftDateKey } from "../lib/transaction-defaults";
import type { CalendarSystem } from "../types";

export function DateChoice({ value, today, calendarSystem, onChange }: { value: string; today: string; calendarSystem: CalendarSystem; onChange: (date: string) => void }) {
  const [open, setOpen] = useState(false);
  const yesterday = shiftDateKey(today, -1);
  // An empty value means no date is chosen yet, as when a bulk edit keeps each entry's own date.
  const custom = Boolean(value) && value !== today && value !== yesterday;
  return <div className="multi-options" role="group" aria-label="Date">
    <button type="button" className={value === today ? "multi-option on" : "multi-option"} onClick={() => onChange(today)}>Today</button>
    <button type="button" className={value === yesterday ? "multi-option on" : "multi-option"} onClick={() => onChange(yesterday)}>Yesterday</button>
    <Popover opened={open} onChange={setOpen} position="bottom-start" shadow="md">
      <Popover.Target><button type="button" className={custom ? "multi-option on" : "multi-option"} onClick={() => setOpen((current) => !current)}>{custom ? formatLedgerDate(value, calendarSystem) : "Pick date"}</button></Popover.Target>
      <Popover.Dropdown className="day-picker-popover"><DatePicker value={value} maxDate={today} firstDayOfWeek={0} onChange={(next) => { if (next) { onChange(next); setOpen(false); } }} /></Popover.Dropdown>
    </Popover>
  </div>;
}

export function AccountChoice({ value, options, onChange }: { value: string; options: { id: string; label: string }[]; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.id === value);
  return <Popover opened={open} onChange={setOpen} position="bottom-start" shadow="md" width="target">
    <Popover.Target><button type="button" className="multi-select" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((shown) => !shown)}><span>{current?.label ?? "Choose account"}</span><CaretDown size={14} weight="bold" /></button></Popover.Target>
    <Popover.Dropdown className="multi-select-menu">
      <div role="listbox" aria-label="Paid with">
        {options.map((option) => <button type="button" role="option" aria-selected={option.id === value} key={option.id || "cash"} className={option.id === value ? "multi-select-option on" : "multi-select-option"} onClick={() => { onChange(option.id); setOpen(false); }}><span>{option.label}</span>{option.id === value && <Check size={14} weight="bold" />}</button>)}
      </div>
    </Popover.Dropdown>
  </Popover>;
}
