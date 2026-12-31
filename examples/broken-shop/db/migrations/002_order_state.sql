-- "status" meant three different things. Orders now have a single state.
alter table orders rename column status to state;
