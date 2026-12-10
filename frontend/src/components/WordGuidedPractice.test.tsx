import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { Word } from "../lib/api";
import { WordGuidedPractice } from "./WordGuidedPractice";

const word: Word = { id: 1, text: "completely new", meaning: "全新的", example: "", kind: "phrase",
  scenario_id: "", mastered: false, created_at: "2026-11-25T10:00:00" };

it("requires correct typed output before removing the scaffold and again for the full expression", async () => {
  const user = userEvent.setup();
  const onDone = vi.fn();
  render(<WordGuidedPractice word={word} prompt={word.meaning} onDone={onDone} onDefer={vi.fn()} />);

  const fill = screen.getByRole("textbox", { name: "补全空白" });
  expect(fill).toHaveFocus();
  expect(screen.getByText("completely ____")).toBeVisible();
  await user.type(fill, "   {Enter}");
  expect(screen.getByRole("button", { name: "检查答案" })).toBeDisabled();
  await user.type(fill, "different{Enter}");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(fill).toBeVisible();
  expect(onDone).not.toHaveBeenCalled();

  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "查看参考表达" }));
  expect(screen.getByText(word.text)).toBeVisible();
  await user.clear(fill);
  await user.type(fill, "new{Enter}");
  const recall = screen.getByRole("textbox", { name: "输入完整英文" });
  expect(recall).toHaveFocus();
  expect(recall).toHaveValue("");
  expect(screen.queryByText("completely ____")).not.toBeInTheDocument();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(screen.getByText(word.meaning)).toBeVisible();
  await user.type(recall, "new{Enter}");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(onDone).not.toHaveBeenCalled();
  await user.clear(recall);
  await user.type(recall, "Completely new!{Enter}");
  expect(onDone).toHaveBeenCalledTimes(1);
});

it("keeps English example context for a single word after its spelling hint is hidden", async () => {
  const user = userEvent.setup();
  const onDone = vi.fn();
  const entry = { ...word, kind: "word", text: "invoice", example: "Please check the invoice.", meaning: "" };
  render(<WordGuidedPractice word={entry} prompt="Please check the ____." onDone={onDone} onDefer={vi.fn()} />);

  expect(screen.getByText("i____")).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "补全空白" }), "nvoice{Enter}");
  expect(screen.queryByText("i____")).not.toBeInTheDocument();
  expect(screen.getByText("Please check the ____.")).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "输入完整英文" }), "invoice{Enter}");
  expect(onDone).toHaveBeenCalledTimes(1);
});

it("removes an English cloze that exposes the rest of the full expression and allows deferring", async () => {
  const user = userEvent.setup();
  const onDone = vi.fn();
  const onDefer = vi.fn();
  const prompt = "The bus leaves at ____.";
  const entry = { ...word, kind: "sentence", text: "The bus leaves at noon.", meaning: "" };
  render(<WordGuidedPractice word={entry} prompt={prompt} onDone={onDone} onDefer={onDefer} />);

  expect(screen.getByText(prompt)).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "补全空白" }), "noon{Enter}");
  expect(screen.getByRole("textbox", { name: "输入完整英文" })).toBeVisible();
  expect(screen.queryByText(prompt)).not.toBeInTheDocument();
  expect(screen.queryByText(entry.text)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  expect(onDefer).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();
});
