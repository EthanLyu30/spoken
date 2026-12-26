import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DailyStudy, StudyOutcomes } from "./StudyInsights";
import { getDailyPlan, getStudyResults } from "../lib/api";

vi.mock("../lib/api", () => ({ getDailyPlan: vi.fn(), getStudyResults: vi.fn() }));

it("limits daily study to available expressions and keeps the actual focus scene", async () => {
  vi.mocked(getDailyPlan).mockResolvedValue({ learn: 2, due: 28, scene: "airport", focus: "articles" });
  render(<MemoryRouter><DailyStudy /></MemoryRouter>);
  expect(await screen.findByRole("link", { name: /学 2 条/ })).toHaveAttribute("href", "/words?study=learn&size=5#wordbag-review");
  expect(screen.getByRole("link", { name: /复习 8 条/ })).toHaveAttribute("href", "/words?study=review&size=8#wordbag-review");
  expect(screen.getByRole("link", { name: /机场值机.*冠词/ })).toHaveAttribute("href", "/prepare/airport?focus=articles");
});

it("keeps missing retention evidence distinct from zero percent", async () => {
  vi.mocked(getStudyResults).mockResolvedValue({ first: 3, second: 1, guided: 1, attempts: 5,
    retention_7: { first: 0, attempts: 1 }, retention_30: { first: 0, attempts: 0 },
    recurring: 1, categories: 2, sessions: 3, used: 1, expressions: 3 });
  render(<StudyOutcomes />);
  await userEvent.click(screen.getByText("学习效果"));
  expect(await screen.findByText("60%")).toBeVisible();
  expect(screen.getByText("0%")).toBeVisible();
  expect(screen.getByText("待积累")).toBeVisible();
});
