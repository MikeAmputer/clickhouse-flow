-- renamed values and tiny changes of an Enum: see the dev version
CREATE TABLE IF NOT EXISTS flow_compare_prod.enum_changes
(
    id UInt64,
    tiny_added Enum8('a' = 1),
    tiny_renamed Enum8('a' = 1),
    tiny_resized Enum8('a' = 1),
    two_values_renamed Enum8('off' = 0, 'on' = 1),
    renamed Enum8('new' = 1, 'paid' = 2, 'packed' = 3, 'shipped' = 4),
    renamed_and_more Enum8('new' = 1, 'old name' = 2, 'removed' = 3, 'shipped' = 4)
)
ENGINE = MergeTree()
ORDER BY id;

-- renamed values and tiny changes of an Enum: a change that fits on the row is shown in full
CREATE TABLE IF NOT EXISTS flow_compare_dev.enum_changes
(
    id UInt64,
    tiny_added Enum8('a' = 1, 'b' = 2),
    tiny_renamed Enum8('b' = 1),
    tiny_resized Enum16('a' = 1),
    two_values_renamed Enum8('disabled' = 0, 'on' = 1),
    renamed Enum8('new' = 1, 'paid' = 2, 'prepared' = 3, 'shipped' = 4), -- 'packed' became 'prepared'
    renamed_and_more Enum8('new' = 1, 'new name' = 2, 'shipped' = 4, 'added' = 5)
)
ENGINE = MergeTree()
ORDER BY id;
