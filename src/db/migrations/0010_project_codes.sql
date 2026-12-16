-- Project codes are generated when a project is created (PRJ-0001, PRJ-0002, …), never typed. The next number is kept in
-- one row: a creation locks it until its transaction ends, so projects created at the same time get different numbers,
-- and a creation that fails gives its number back. The number only goes up: a deleted project's code is never given to
-- another project. The row is created by the first project created after this migration, starting after the highest
-- PRJ- code that already exists (see createProject). Codes of existing projects are kept as they are.
CREATE TABLE project_code_counter (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  next_value  integer NOT NULL CHECK (next_value > 0)
);
