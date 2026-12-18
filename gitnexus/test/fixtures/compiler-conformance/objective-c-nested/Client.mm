@interface Reader
@end

@interface Writer
- (int)read;
@end

@interface Factory
+ (int)ping;
+ (void)consume:(int)item;
@end

int initial = [Factory ping];

int exercise(Reader *reader) {
  [Factory consume:[reader read]];
  return [Factory ping];
}
