defmodule CommentOnly do
  defp parse(source) do
    {:ok, quoted, comments} = Code.string_to_quoted_with_comments(source)

    syntax =
      Macro.prewalk(quoted, fn
        {form, meta, args} when is_list(meta) ->
          {form, Keyword.drop(meta, [:line, :column]), args}

        node ->
          node
      end)

    lines = String.split(source, "\n")

    shebang =
      case List.first(lines) do
        line when is_binary(line) ->
          if String.starts_with?(line, "#!"), do: [{1, 1, line, line}], else: []

        _ ->
          []
      end

    directives =
      shebang ++
        (for %{line: line, column: column, text: text} <- comments,
             Regex.match?(
               ~r/\b(?:credo|dialyzer|sobelow|formatter|SPDX-License-Identifier|copyright)\b/i,
               text
             ) do
           {line, column, text, Enum.at(lines, line)}
         end)

    code =
      comments
      |> Enum.reduce(lines, fn %{line: line, column: column}, acc ->
        List.update_at(acc, line - 1, fn raw ->
          raw
          |> String.to_charlist()
          |> Enum.take(column - 1)
          |> List.to_string()
          |> String.trim_trailing()
        end)
      end)
      |> Enum.with_index(1)
      |> Enum.reject(fn {line, index} ->
        line == "" and Enum.any?(comments, &(&1.line == index))
      end)
      |> Enum.map(&elem(&1, 0))
      # Blank lines carry no meaning outside strings and heredocs, which the syntax tree comparison covers; deleting
      # a comment can leave some that `mix format` removes.
      |> Enum.reject(&(String.trim(&1) == ""))

    {syntax, directives, code, Enum.map(comments, & &1.text)}
  end

  def compare(before, later) do
    {before_ast, before_directives, before_code, before_comments} = parse(before)
    {later_ast, later_directives, later_code, later_comments} = parse(later)

    if before_ast != later_ast, do: IO.puts("has an Elixir syntax tree change")

    if before_directives != later_directives,
      do: IO.puts("changes or moves a protected directive")

    if before_code != later_code, do: IO.puts("changes text outside ordinary comments")
    if before_comments == later_comments, do: IO.puts("has no comment changes")
  end
end

[before, later] =
  IO.binread(:stdio, :eof)
  |> :binary.split("\n")
  |> Enum.map(&Base.decode64!/1)

CommentOnly.compare(before, later)
