from app import Repo, RepoService, User, UserService
users = UserService()
users.users = [User()]
users.process_users(users.users)
repos = RepoService()
repos.repos = [Repo()]
repos.process_repos(repos.repos)
