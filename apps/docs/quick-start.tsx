"use client";

import { OynProvider } from "@oyn/react";
import { Tabs, TabsList, TabsTab } from "@/components/ui/oyn/tabs";

export function TimeRangeTabs() {
  return (
    <Tabs defaultValue="week">
      <TabsList aria-label="Time range">
        <TabsTab value="day">Day</TabsTab>
        <TabsTab value="week">Week</TabsTab>
        <TabsTab value="month">Month</TabsTab>
      </TabsList>
    </Tabs>
  );
}

export default function App() {
  return (
    <OynProvider>
      <TimeRangeTabs />
    </OynProvider>
  );
}
