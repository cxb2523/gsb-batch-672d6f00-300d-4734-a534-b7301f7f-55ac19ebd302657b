"use client";
import { useContext, useEffect, useRef } from "react";
import { mountRecorder } from "./recorder";
import { SiteInputs } from "../surface-provider";
import "./style.css";
import "./inspection.css";

export function Recorder({ markup }: { markup: string }) {
  const root = useRef<HTMLDivElement>(null);
  const inputs = useContext(SiteInputs);
  useEffect(() => {
    if (root.current && inputs)
      return mountRecorder(root.current, inputs);
  }, [inputs]);
  return (
    <div
      ref={root}
      className="field-recorder recorder-demo"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}
